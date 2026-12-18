/**
 * Skry Cloud API handlers, written against Web Request/Response so the same
 * code runs as Vercel Functions (api/v1/*.ts), in the local dev server and
 * in tests (ADR-0007).
 *
 *   POST /api/v1/ingest    API key → validate → rate limit → idempotent upsert
 *   GET  /api/v1/health    database reachability
 *   GET  /api/v1/orgs      orgs the caller may read
 *   GET  /api/v1/sessions  ?org=&limit=&offset=&sort=&dir=&q=  one page
 *   GET  /api/v1/session   ?org=&id=                          one summary
 *   GET  /api/v1/stats     ?org=                              overview figures
 */
import { parseApiKey, secretMatches, sha256Hex } from "./auth.js";
import { BodyTooLarge, bearerToken, error, json, readBody, requestId } from "./http.js";
import {
  IngestEnvelope,
  MAX_BODY_BYTES,
  SessionSummary,
  describeIssues,
  type Rejection,
} from "./schema.js";
import { StoreError, type CloudStore, type PageQuery, type SessionRow } from "./store.js";

export interface RequestLog {
  request_id: string;
  route: string;
  status: number;
  latency_ms: number;
  org_id?: string;
  batch?: number;
  accepted?: number;
  unchanged?: number;
  rejected?: number;
  replayed?: boolean;
}

export interface Deps {
  store: CloudStore;
  /** Structured request log (one JSON line per request in production). */
  log?: (entry: RequestLog) => void;
  /** Error monitor (Sentry when configured); never given request bodies or keys. */
  captureException?: (err: unknown, context: { request_id: string; route: string }) => void;
}

type Handler = (request: Request, deps: Deps, ctx: Ctx) => Promise<Response>;

interface Ctx {
  requestId: string;
  route: string;
  log: Partial<RequestLog>;
}

/** Wraps a handler with method checks, request ids, logging and error capture. */
export function route(name: string, method: "GET" | "POST", handler: Handler) {
  return async (request: Request, deps: Deps): Promise<Response> => {
    const started = performance.now();
    const ctx: Ctx = { requestId: requestId(request), route: name, log: {} };
    let response: Response;
    if (request.method !== method) {
      response = error(405, "method_not_allowed", `Use ${method}.`, { Allow: method });
    } else {
      try {
        response = await handler(request, deps, ctx);
      } catch (err) {
        deps.captureException?.(err, { request_id: ctx.requestId, route: name });
        response = isAuthFailure(err)
          ? error(401, "invalid_token", "The access token was rejected.")
          : error(503, "unavailable", "The database is unavailable; retry later.", { "Retry-After": "5" });
      }
    }
    response.headers.set("X-Request-Id", ctx.requestId);
    deps.log?.({
      request_id: ctx.requestId,
      route: name,
      status: response.status,
      latency_ms: Math.round((performance.now() - started) * 10) / 10,
      ...ctx.log,
    });
    return response;
  };
}

/** PostgREST answers a bad or expired user JWT with PGRST30x. */
function isAuthFailure(err: unknown): boolean {
  return err instanceof StoreError && typeof err.code === "string" && /^PGRST30\d$/.test(err.code);
}

const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{8,200}$/;

/** Maps a validated summary to the `cloud_sessions` columns ingest writes. */
export function toRow(s: SessionSummary): SessionRow {
  return {
    id: s.id,
    agent_name: s.agent,
    model: s.model,
    started_at: s.started_at,
    ended_at: s.ended_at,
    score: s.score,
    score_status: s.score_status,
    score_breakdown: s.score_breakdown,
    checks: s.checks,
    files_changed: s.diff?.files_changed ?? 0,
    lines_added: s.diff?.lines_added ?? 0,
    lines_removed: s.diff?.lines_removed ?? 0,
    tokens: s.usage?.tokens ?? null,
    cost_usd: s.usage?.cost_usd ?? null,
    cost_source: s.usage?.cost_source ?? null,
    usage: s.usage,
    tool_calls: s.tool_calls,
    regressions: s.regressions,
    regressions_count: s.regressions.length,
    task_redacted: s.task,
    repo_fingerprint: s.repo,
    // Computed here, not trusted from the client: the canonical JSON of the
    // validated summary (zod rebuilds objects in schema key order).
    content_hash: sha256Hex(JSON.stringify(s)),
  };
}

export const ingest = route("ingest", "POST", async (request, deps, ctx) => {
  const key = parseApiKey(request.headers.get("authorization"));
  if (key === null) {
    return error(401, "invalid_api_key", "Send Authorization: Bearer skry_<prefix>_<secret>.", {
      "WWW-Authenticate": 'Bearer realm="skry"',
    });
  }
  const contentType = request.headers.get("content-type") ?? "";
  if (!/^application\/json(\s*;|$)/i.test(contentType)) {
    return error(415, "unsupported_media_type", "Send Content-Type: application/json.");
  }

  let raw: Uint8Array;
  try {
    raw = await readBody(request, MAX_BODY_BYTES);
  } catch (err) {
    if (err instanceof BodyTooLarge) {
      return error(413, "payload_too_large", `Bodies are limited to ${MAX_BODY_BYTES} bytes; send smaller batches.`);
    }
    throw err;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  } catch {
    return error(400, "invalid_json", "The body is not valid UTF-8 JSON.");
  }
  const envelope = IngestEnvelope.safeParse(parsed);
  if (!envelope.success) {
    return error(400, "invalid_request", describeIssues(envelope.error));
  }

  const requestHash = sha256Hex(raw);
  const headerKey = request.headers.get("idempotency-key");
  if (headerKey !== null && !IDEMPOTENCY_KEY_RE.test(headerKey)) {
    return error(400, "invalid_idempotency_key", "Idempotency-Key must be 8-200 characters of [A-Za-z0-9._:-].");
  }
  // Without the header, identical bodies still collapse onto one receipt.
  const idempotencyKey = headerKey ?? `body:${requestHash}`;

  // Authenticate before doing any work for the caller beyond parsing.
  const row = await deps.store.keyByPrefix(key.prefix);
  const valid = secretMatches(key.secret, row?.secret_hash ?? null);
  if (!row || !valid || row.revoked) {
    return error(401, "invalid_api_key", "The API key is unknown or revoked.", {
      "WWW-Authenticate": 'Bearer realm="skry"',
    });
  }
  ctx.log.org_id = row.org_id;

  const sessions: SessionRow[] = [];
  const rejected: Rejection[] = [];
  const seen = new Set<string>();
  for (const item of envelope.data.sessions) {
    const result = SessionSummary.safeParse(item);
    const id = typeof (item as { id?: unknown })?.id === "string" ? ((item as { id: string }).id.slice(0, 64)) : null;
    if (!result.success) {
      rejected.push({ id, reason: describeIssues(result.error) });
    } else if (seen.has(result.data.id)) {
      rejected.push({ id: result.data.id, reason: "duplicate id in this batch" });
    } else {
      seen.add(result.data.id);
      sessions.push(toRow(result.data));
    }
  }
  ctx.log.batch = envelope.data.sessions.length;

  const outcome = await deps.store.ingest({
    keyId: row.id,
    idempotencyKey,
    requestHash,
    sessions,
    rejected,
  });

  switch (outcome.status) {
    case 200:
      ctx.log.accepted = outcome.body.accepted;
      ctx.log.unchanged = outcome.body.unchanged;
      ctx.log.rejected = outcome.body.rejected.length;
      ctx.log.replayed = outcome.replayed;
      return json(200, outcome.body, { "Idempotent-Replayed": String(outcome.replayed) });
    case 401:
      return error(401, "invalid_api_key", "The API key is unknown or revoked.");
    case 409:
      return error(409, "request_in_progress", "A request with this Idempotency-Key is still running.", {
        "Retry-After": "1",
      });
    case 422:
      return error(422, "idempotency_key_reused", "This Idempotency-Key was used for a different body.");
    case 429:
      return error(429, "rate_limited", "Too many requests for this API key.", {
        "Retry-After": String(Math.max(1, Math.ceil(outcome.retry_after_ms / 1000))),
      });
  }
});

export const health = route("health", "GET", async (_request, deps) => {
  try {
    await deps.store.health();
    return json(200, { ok: true, db: "ok" });
  } catch {
    return json(503, { ok: false, db: "unreachable" }, { "Retry-After": "5" });
  }
});

const ORG_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const SORT_KEYS = ["started_at", "score", "files_changed", "lines_added", "regressions_count"];

/** The caller's Supabase access token; Skry API keys are for ingest only. */
function readToken(request: Request): { token: string | null } | Response {
  const token = bearerToken(request);
  if (token !== null && token.startsWith("skry_")) {
    return error(401, "wrong_credential", "API keys can only ingest. Sign in to read an org.");
  }
  if (request.headers.get("authorization") !== null && token === null) {
    return error(401, "invalid_token", "Send Authorization: Bearer <access token>.");
  }
  return { token };
}

function orgParam(url: URL): string | Response {
  const org = url.searchParams.get("org") ?? "";
  return ORG_RE.test(org) ? org : error(400, "invalid_org", "Pass ?org=<slug>.");
}

/** Orgs that are hidden by RLS and orgs that do not exist answer alike. */
const notFound = () => error(404, "not_found", "No such org, or you are not a member.");

export const orgs = route("orgs", "GET", async (request, deps) => {
  const auth = readToken(request);
  if (auth instanceof Response) return auth;
  return json(200, { orgs: await deps.store.visibleOrgs(auth.token) });
});

export function parsePageQuery(params: URLSearchParams): PageQuery {
  const int = (name: string, fallback: number, min: number, max: number): number => {
    const raw = params.get(name);
    const n = raw === null || raw.trim() === "" ? Number.NaN : Number(raw);
    return Number.isInteger(n) ? Math.min(max, Math.max(min, n)) : fallback;
  };
  const sort = params.get("sort") ?? "";
  return {
    limit: int("limit", 100, 1, 500),
    offset: int("offset", 0, 0, 1_000_000),
    sort: SORT_KEYS.includes(sort) ? sort : "started_at",
    dir: params.get("dir") === "asc" ? "asc" : "desc",
    q: (params.get("q") ?? "").trim().slice(0, 200),
  };
}

export const sessions = route("sessions", "GET", async (request, deps) => {
  const auth = readToken(request);
  if (auth instanceof Response) return auth;
  const url = new URL(request.url);
  const org = orgParam(url);
  if (org instanceof Response) return org;
  const page = await deps.store.sessionPage(auth.token, org, parsePageQuery(url.searchParams));
  return page === null ? notFound() : json(200, page);
});

export const session = route("session", "GET", async (request, deps) => {
  const auth = readToken(request);
  if (auth instanceof Response) return auth;
  const url = new URL(request.url);
  const org = orgParam(url);
  if (org instanceof Response) return org;
  const id = url.searchParams.get("id") ?? "";
  if (!/^[A-Za-z0-9_.:-]{1,64}$/.test(id)) return error(400, "invalid_id", "Pass ?id=<session id>.");
  const detail = await deps.store.session(auth.token, org, id);
  return detail === null ? error(404, "not_found", "No such session.") : json(200, detail);
});

export const stats = route("stats", "GET", async (request, deps) => {
  const auth = readToken(request);
  if (auth instanceof Response) return auth;
  const org = orgParam(new URL(request.url));
  if (org instanceof Response) return org;
  const result = await deps.store.stats(auth.token, org);
  return result === null ? notFound() : json(200, result);
});
