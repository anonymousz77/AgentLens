/**
 * HTTP side of `skry push`: batching, idempotency keys and retries.
 *
 * Retries cover timeouts, network errors, 409 (the same batch still running),
 * 429 and 5xx, with exponential backoff and full jitter, honouring
 * Retry-After. Any other 4xx is final: the client never loops on a request
 * the server has refused.
 */
import { createHash } from "node:crypto";
import { CLOUD_SCHEMA_VERSION, type CloudSessionSummary } from "./summary";

/** Server limits (cloud/src/schema.ts): sessions per request and body bytes. */
export const MAX_BATCH_SESSIONS = 50;
export const MAX_BODY_BYTES = 1024 * 1024;
/** Batches are cut below the server's body limit, leaving room for the envelope. */
const TARGET_BODY_BYTES = 900 * 1024;

export interface Batch {
  sessions: CloudSessionSummary[];
  hashes: string[];
  body: string;
  idempotencyKey: string;
}

/** The exact request body for a list of summaries. */
export function batchBody(sessions: CloudSessionSummary[]): string {
  return JSON.stringify({ schema_version: CLOUD_SCHEMA_VERSION, sessions });
}

/**
 * Derived from the batch's contents, so a retry of the same batch (even from
 * a later `skry push` after a crash) carries the same key.
 */
export function idempotencyKey(ids: string[], hashes: string[]): string {
  const h = createHash("sha256");
  ids.forEach((id, i) => h.update(`${id}\u0000${hashes[i]}\u0000`));
  return `skry-${h.digest("hex").slice(0, 48)}`;
}

/** Splits summaries into batches of at most 50 sessions and ~900 KiB each. */
export function planBatches(
  items: Array<{ summary: CloudSessionSummary; hash: string }>,
  maxSessions = MAX_BATCH_SESSIONS,
  maxBytes = TARGET_BODY_BYTES
): Batch[] {
  const batches: Batch[] = [];
  let current: typeof items = [];
  let size = 0;
  const flush = () => {
    if (current.length === 0) return;
    const sessions = current.map((c) => c.summary);
    const hashes = current.map((c) => c.hash);
    batches.push({ sessions, hashes, body: batchBody(sessions), idempotencyKey: idempotencyKey(sessions.map((s) => s.id), hashes) });
    current = [];
    size = 0;
  };
  for (const item of items) {
    const bytes = Buffer.byteLength(JSON.stringify(item.summary), "utf8") + 1;
    if (current.length >= maxSessions || (current.length > 0 && size + bytes > maxBytes)) flush();
    current.push(item);
    size += bytes;
  }
  flush();
  return batches;
}

export interface IngestResult {
  accepted: number;
  unchanged: number;
  rejected: Array<{ id: string | null; reason: string }>;
}

export type SendResult =
  | { ok: true; result: IngestResult; replayed: boolean; attempts: number }
  | { ok: false; status: number | null; error: string; attempts: number };

export interface SendOptions {
  url: URL;
  key: string;
  userAgent: string;
  fetch?: typeof fetch;
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

const RETRYABLE = (status: number) => status === 408 || status === 409 || status === 429 || status >= 500;

/** Seconds or an HTTP date; null when absent or unusable. */
export function parseRetryAfter(value: string | null, now = Date.now()): number | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const at = Date.parse(trimmed);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
}

export function backoffDelay(attempt: number, base: number, max: number, random: () => number, retryAfterMs: number | null): number {
  const jitter = random() * Math.min(max, base * 2 ** attempt);
  return Math.min(max, Math.max(retryAfterMs ?? 0, jitter));
}

async function errorMessage(res: Response): Promise<string> {
  const text = await res.text().catch(() => "");
  try {
    const body = JSON.parse(text) as { error?: string; message?: string };
    return [body.error, body.message].filter(Boolean).join(": ") || `HTTP ${res.status}`;
  } catch {
    return `HTTP ${res.status}${text ? `: ${text.slice(0, 200)}` : ""}`;
  }
}

export async function sendBatch(batch: Batch, opts: SendOptions): Promise<SendResult> {
  const doFetch = opts.fetch ?? fetch;
  const maxAttempts = opts.maxAttempts ?? 5;
  const base = opts.baseDelayMs ?? 500;
  const max = opts.maxDelayMs ?? 30_000;
  const sleep = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const random = opts.random ?? Math.random;

  let lastError = "no attempt made";
  let lastStatus: number | null = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let retryAfter: number | null = null;
    try {
      const res = await doFetch(opts.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${opts.key}`,
          "Idempotency-Key": batch.idempotencyKey,
          "User-Agent": opts.userAgent,
        },
        body: batch.body,
        redirect: "error",
        signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
      });
      if (res.ok) {
        const result = (await res.json()) as IngestResult;
        return { ok: true, result, replayed: res.headers.get("Idempotent-Replayed") === "true", attempts: attempt + 1 };
      }
      lastStatus = res.status;
      lastError = await errorMessage(res);
      if (!RETRYABLE(res.status)) return { ok: false, status: res.status, error: lastError, attempts: attempt + 1 };
      retryAfter = parseRetryAfter(res.headers.get("retry-after"));
    } catch (err) {
      lastStatus = null;
      lastError = err instanceof Error ? (err.name === "TimeoutError" ? "request timed out" : err.message) : String(err);
    }
    if (attempt + 1 < maxAttempts) await sleep(backoffDelay(attempt, base, max, random, retryAfter));
  }
  return { ok: false, status: lastStatus, error: lastError, attempts: maxAttempts };
}
