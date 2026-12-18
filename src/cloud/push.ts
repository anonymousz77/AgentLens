/**
 * `skry push`: send the summaries of sessions that are new or changed since
 * the last acknowledged push (DESIGN §5.10, §7). State only advances for
 * batches the server acknowledged, and never for sessions it rejected.
 */
import { execFileSync } from "node:child_process";
import type { Db } from "../db/driver";
import { transaction } from "../db/driver";
import { isInitialized, openDatabase, skryDir } from "../db/database";
import { loadScoringConfig } from "../config";
import { computeScore } from "../scoring/score";
import { VERSION } from "../version";
import { ingestUrl, loadCloudSettings, type CloudSettings } from "./config";
import { planBatches, sendBatch, type Batch, type IngestResult } from "./client";
import { loadLocalSessions, normaliseRemote, summaryHash, toSummary, type CloudSessionSummary } from "./summary";

export interface PushOptions {
  /** Print what would be sent; send nothing and change nothing. */
  dryRun?: boolean;
  /** Ignore the cursor and send every eligible session again. */
  all?: boolean;
  /** Send at most this many sessions (oldest first). */
  limit?: number;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  /** Progress lines (one per batch). */
  onBatch?: (info: { index: number; count: number; batch: Batch; outcome?: BatchOutcome }) => void;
}

export type BatchOutcome =
  | { ok: true; result: IngestResult; replayed: boolean; attempts: number }
  | { ok: false; status: number | null; error: string; attempts: number };

export interface PushReport {
  endpoint: string | null;
  dryRun: boolean;
  /** Ended sessions in the local database. */
  eligible: number;
  /** Sessions whose summary differs from the last acknowledged push. */
  pending: number;
  batches: Batch[];
  accepted: number;
  unchanged: number;
  rejected: Array<{ id: string | null; reason: string }>;
  /** Batches acknowledged by the server. */
  sentBatches: number;
  failure: { status: number | null; error: string } | null;
  settings: Pick<CloudSettings, "policy" | "sources" | "warnings">;
}

/** Normalised `origin` remote, or null (no remote, not a git repo, git missing). */
export function originRemote(repoRoot: string): string | null {
  try {
    const out = execFileSync("git", ["-C", repoRoot, "remote", "get-url", "origin"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
      timeout: 10_000,
    });
    return normaliseRemote(out);
  } catch {
    return null;
  }
}

function pushedHashes(db: Db, endpoint: string): Map<string, string> {
  const rows = db
    .prepare("SELECT session_id, content_hash FROM sync_state WHERE endpoint = ?")
    .all(endpoint) as Array<{ session_id: string; content_hash: string }>;
  return new Map(rows.map((r) => [r.session_id, r.content_hash]));
}

function recordPushed(db: Db, endpoint: string, items: Array<{ id: string; hash: string }>): void {
  const now = new Date().toISOString();
  const stmt = db.prepare(
    "INSERT INTO sync_state (session_id, endpoint, content_hash, pushed_at) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT(session_id, endpoint) DO UPDATE SET content_hash = excluded.content_hash, pushed_at = excluded.pushed_at"
  );
  transaction(db, () => {
    for (const item of items) stmt.run(item.id, endpoint, item.hash, now);
  });
}

export class PushConfigError extends Error {}

export async function pushSessions(repoRoot: string, opts: PushOptions = {}): Promise<PushReport> {
  if (!isInitialized(repoRoot)) throw new PushConfigError("Skry is not initialised here; run `skry init` first");
  if (opts.limit !== undefined && (!Number.isInteger(opts.limit) || opts.limit < 0)) {
    throw new PushConfigError("--limit must be a whole number of sessions");
  }
  const env = opts.env ?? process.env;
  const settings = loadCloudSettings(skryDir(repoRoot), env);

  let endpoint: URL | null = null;
  if (settings.url !== null) endpoint = ingestUrl(settings.url);
  if (!opts.dryRun) {
    if (endpoint === null) {
      throw new PushConfigError(
        `No Skry Cloud URL. Set SKRY_CLOUD_URL or "url" in ${settings.sources.configFile}`
      );
    }
    if (settings.key === null) {
      throw new PushConfigError(`No API key. Set SKRY_CLOUD_KEY or "key" in ${settings.sources.configFile}`);
    }
    if (!/^skry_[0-9a-f]{12}_[0-9a-f]{64}$/.test(settings.key)) {
      throw new PushConfigError("The API key does not look like skry_<prefix>_<secret>");
    }
  }
  // The cursor is per endpoint, so pointing at another deployment sends everything again.
  const endpointId = endpoint ? `${endpoint.origin}${endpoint.pathname}` : "(dry-run)";

  const db = openDatabase(repoRoot);
  try {
    const scoring = loadScoringConfig(repoRoot);
    const remoteUrl = originRemote(repoRoot);
    const local = loadLocalSessions(db);
    const summaries = local.map((s) => {
      const summary: CloudSessionSummary = toSummary(s, {
        policy: settings.policy,
        salt: settings.salt,
        remoteUrl,
        breakdown: (baseline, final) =>
          baseline.length > 0 || final.length > 0 ? computeScore({ baseline, final }, scoring).breakdown : [],
      });
      return { summary, hash: summaryHash(summary) };
    });

    const pushed = opts.all || endpoint === null ? new Map<string, string>() : pushedHashes(db, endpointId);
    let pending = summaries.filter((s) => pushed.get(s.summary.id) !== s.hash);
    const pendingCount = pending.length;
    if (opts.limit !== undefined) pending = pending.slice(0, opts.limit);
    const batches = planBatches(pending);

    const report: PushReport = {
      endpoint: endpoint?.toString() ?? null,
      dryRun: Boolean(opts.dryRun),
      eligible: summaries.length,
      pending: pendingCount,
      batches,
      accepted: 0,
      unchanged: 0,
      rejected: [],
      sentBatches: 0,
      failure: null,
      settings: { policy: settings.policy, sources: settings.sources, warnings: settings.warnings },
    };
    if (opts.dryRun) {
      batches.forEach((batch, index) => opts.onBatch?.({ index, count: batches.length, batch }));
      return report;
    }

    for (const [index, batch] of batches.entries()) {
      const outcome = await sendBatch(batch, {
        url: endpoint!,
        key: settings.key!,
        userAgent: `skry/${VERSION}`,
        ...(opts.fetch ? { fetch: opts.fetch } : {}),
        ...(opts.sleep ? { sleep: opts.sleep } : {}),
        ...(opts.random ? { random: opts.random } : {}),
      });
      opts.onBatch?.({ index, count: batches.length, batch, outcome });
      if (!outcome.ok) {
        report.failure = { status: outcome.status, error: outcome.error };
        break;
      }
      report.sentBatches++;
      report.accepted += outcome.result.accepted;
      report.unchanged += outcome.result.unchanged;
      report.rejected.push(...outcome.result.rejected);
      const rejectedIds = new Set(outcome.result.rejected.map((r) => r.id));
      recordPushed(
        db,
        endpointId,
        batch.sessions.map((s, i) => ({ id: s.id, hash: batch.hashes[i]! })).filter((s) => !rejectedIds.has(s.id))
      );
      // A rejection is a client-side bug or a schema mismatch: stop rather than repeat it.
      if (outcome.result.rejected.length > 0) break;
    }
    return report;
  } finally {
    db.close();
  }
}
