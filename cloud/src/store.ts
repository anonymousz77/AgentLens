/**
 * The API's only door to the database: PostgREST RPC calls through supabase-js.
 *
 * Writes use the secret (service role) key. Reads use the publishable key and,
 * when present, the caller's Supabase access token, so Postgres evaluates RLS
 * as that user (or as `anon`): the API is not what keeps orgs apart.
 */
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { IngestResponse } from "./schema.js";

export interface KeyRow {
  id: string;
  org_id: string;
  secret_hash: string;
  revoked: boolean;
}

/** A summary as stored: the columns of `cloud_sessions` that ingest writes. */
export interface SessionRow {
  id: string;
  agent_name: string | null;
  model: string | null;
  started_at: string;
  ended_at: string | null;
  score: number | null;
  score_status: string | null;
  score_breakdown: unknown[];
  checks: unknown[];
  files_changed: number;
  lines_added: number;
  lines_removed: number;
  tokens: number | null;
  cost_usd: number | null;
  cost_source: string | null;
  usage: unknown;
  tool_calls: unknown[];
  regressions: unknown[];
  regressions_count: number;
  task_redacted: string | null;
  repo_fingerprint: string | null;
  content_hash: string;
}

export type IngestOutcome =
  | { status: 200; body: IngestResponse; replayed: boolean }
  | { status: 401; error: string }
  | { status: 409; error: string }
  | { status: 422; error: string }
  | { status: 429; error: string; retry_after_ms: number };

export interface IngestArgs {
  keyId: string;
  idempotencyKey: string;
  requestHash: string;
  sessions: SessionRow[];
  rejected: IngestResponse["rejected"];
}

export interface PageQuery {
  limit: number;
  offset: number;
  sort: string;
  dir: "asc" | "desc";
  q: string;
}

export interface CloudStore {
  keyByPrefix(prefix: string): Promise<KeyRow | null>;
  ingest(args: IngestArgs): Promise<IngestOutcome>;
  health(): Promise<void>;
  /** Reads: `token` is the caller's Supabase access token, or null for anonymous. */
  visibleOrgs(token: string | null): Promise<unknown[]>;
  sessionPage(token: string | null, org: string, query: PageQuery): Promise<unknown | null>;
  session(token: string | null, org: string, id: string): Promise<unknown | null>;
  stats(token: string | null, org: string): Promise<unknown | null>;
}

export class StoreError extends Error {
  constructor(
    message: string,
    readonly code: string | undefined
  ) {
    super(message);
    this.name = "StoreError";
  }
}

export interface SupabaseStoreOptions {
  url: string;
  /** Secret key (`sb_secret_...`) or legacy service_role key: server only. */
  secretKey: string;
  /** Publishable key (`sb_publishable_...`) or legacy anon key. */
  publishableKey: string;
  /** For tests: a fetch that stands in for PostgREST. */
  fetch?: typeof fetch;
}

const CLIENT_OPTIONS = { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } };

export class SupabaseStore implements CloudStore {
  private readonly service: SupabaseClient;
  private readonly anon: SupabaseClient;

  constructor(private readonly opts: SupabaseStoreOptions) {
    const global = opts.fetch ? { fetch: opts.fetch } : {};
    this.service = createClient(opts.url, opts.secretKey, { ...CLIENT_OPTIONS, global });
    this.anon = createClient(opts.url, opts.publishableKey, { ...CLIENT_OPTIONS, global });
  }

  private reader(token: string | null): SupabaseClient {
    if (token === null) return this.anon;
    return createClient(this.opts.url, this.opts.publishableKey, {
      ...CLIENT_OPTIONS,
      global: { ...(this.opts.fetch ? { fetch: this.opts.fetch } : {}), headers: { Authorization: `Bearer ${token}` } },
    });
  }

  private async call<T>(client: SupabaseClient, fn: string, args: Record<string, unknown>): Promise<T> {
    const { data, error } = await client.rpc(fn, args);
    if (error) throw new StoreError(`${fn}: ${error.message}`, error.code);
    return data as T;
  }

  keyByPrefix(prefix: string): Promise<KeyRow | null> {
    return this.call<KeyRow | null>(this.service, "api_key_for_prefix", { p_prefix: prefix });
  }

  // Two calls, two transactions: the rate-limit token is taken and committed
  // first, so the key's bucket row is never locked while a batch is written
  // and requests with one key run side by side.
  async ingest(a: IngestArgs): Promise<IngestOutcome> {
    const admitted = await this.call<IngestOutcome>(this.service, "ingest_admit", { p_key_id: a.keyId });
    if (admitted.status !== 200) return admitted;
    return this.call<IngestOutcome>(this.service, "ingest_write", {
      p_key_id: a.keyId,
      p_idempotency_key: a.idempotencyKey,
      p_request_hash: a.requestHash,
      p_sessions: a.sessions,
      p_rejected: a.rejected,
    });
  }

  async health(): Promise<void> {
    await this.call(this.service, "skry_health", {});
  }

  visibleOrgs(token: string | null): Promise<unknown[]> {
    return this.call<unknown[]>(this.reader(token), "visible_orgs", {});
  }

  sessionPage(token: string | null, org: string, q: PageQuery): Promise<unknown | null> {
    return this.call(this.reader(token), "org_session_page", {
      p_org: org,
      p_limit: q.limit,
      p_offset: q.offset,
      p_sort: q.sort,
      p_dir: q.dir,
      p_q: q.q,
    });
  }

  session(token: string | null, org: string, id: string): Promise<unknown | null> {
    return this.call(this.reader(token), "org_session", { p_org: org, p_id: id });
  }

  stats(token: string | null, org: string): Promise<unknown | null> {
    return this.call(this.reader(token), "org_stats", { p_org: org });
  }
}
