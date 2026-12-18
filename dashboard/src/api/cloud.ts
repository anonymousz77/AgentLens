/**
 * The `cloud` data source: the same views, fed by a Skry Cloud deployment's
 * read API (cloud/src/handlers.ts) instead of the CLI's local server.
 *
 * Which org is shown: `?org=<slug>` in the URL, else the last org chosen on
 * this browser, else the public demo org. Requests carry the signed-in
 * member's Supabase access token, if any; Postgres RLS decides what it may
 * read, so a missing or foreign org simply answers 404.
 */
import type { AgentStats, Check, CheckDelta, CostSource, SessionDetail } from "./types";
import type { SessionPage, SessionPageQuery } from "./paging";
import { sessionPageSearch } from "./paging";
import { getAccessToken } from "../cloud/auth";

export const CLOUD_API = (import.meta.env.VITE_SKRY_CLOUD_API ?? "/api/v1").replace(/\/+$/, "");
export const DEMO_ORG = import.meta.env.VITE_SKRY_DEMO_ORG ?? "demo";
const ORG_KEY = "skry.org";
const ORG_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

export interface CloudOrg {
  slug: string;
  name: string;
  is_public_demo: boolean;
  retention_days: number;
  role: "owner" | "admin" | "member" | null;
}

/** The org this page shows (fixed for the page's lifetime; switching reloads). */
export function currentOrg(): string {
  const fromUrl = new URLSearchParams(window.location.search).get("org");
  if (fromUrl !== null && ORG_RE.test(fromUrl)) return fromUrl;
  try {
    const saved = window.localStorage.getItem(ORG_KEY);
    if (saved !== null && ORG_RE.test(saved)) return saved;
  } catch {
    // Storage can be unavailable (private mode); the demo org is the fallback.
  }
  return DEMO_ORG;
}

export function switchOrg(slug: string): void {
  if (!ORG_RE.test(slug)) return;
  try {
    window.localStorage.setItem(ORG_KEY, slug);
  } catch {
    // Not remembered; the URL still carries it.
  }
  const url = new URL(window.location.href);
  url.searchParams.set("org", slug);
  url.pathname = "/app";
  window.location.assign(url.toString());
}

export class CloudHttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
    this.name = "CloudHttpError";
  }
}

async function get<T>(path: string): Promise<T> {
  const token = await getAccessToken();
  const res = await fetch(`${CLOUD_API}${path}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    credentials: "omit",
  });
  if (!res.ok) {
    let message = `HTTP ${res.status}`;
    try {
      const body = (await res.json()) as { message?: string };
      if (body.message) message = body.message;
    } catch {
      // Not JSON: keep the status line.
    }
    throw new CloudHttpError(res.status, message);
  }
  return res.json() as Promise<T>;
}

const org = () => encodeURIComponent(currentOrg());

let orgsRequest: Promise<CloudOrg[]> | null = null;

/** Orgs the caller can read; one request per page load unless `refresh` (after sign-in or out). */
export function fetchOrgs(refresh = false): Promise<CloudOrg[]> {
  if (refresh || orgsRequest === null) {
    orgsRequest = get<{ orgs: CloudOrg[] }>("/orgs").then((r) => r.orgs);
    orgsRequest.catch(() => (orgsRequest = null));
  }
  return orgsRequest;
}

export const fetchCloudSessionPage = (query: SessionPageQuery): Promise<SessionPage> =>
  get<SessionPage>(`/sessions?org=${org()}&${sessionPageSearch(query)}`);

export const fetchCloudStats = (): Promise<AgentStats> => get<AgentStats>(`/stats?org=${org()}`);

/** A stored summary, as GET /api/v1/session returns it. */
export interface CloudSession {
  id: string;
  agent_name: string | null;
  model: string | null;
  started_at: string;
  ended_at: string | null;
  score: number | null;
  score_status: string | null;
  score_breakdown: Array<{ reason: string; delta: number }>;
  checks: Array<{
    kind: string;
    phase: "baseline" | "final";
    passed: number;
    failed: number;
    total: number;
    coverage_pct: number | null;
    runtime_ms: number | null;
    cached: boolean;
  }>;
  files_changed: number;
  lines_added: number;
  lines_removed: number;
  tokens: number | null;
  cost_usd: number | null;
  cost_source: string | null;
  regressions: Array<{ description: string; severity: "low" | "medium" | "high" | "critical" }>;
  task: string | null;
}

/**
 * Maps a summary onto the detail view's shape. What Cloud never has stays
 * empty: no patch, no raw output, no file or hunk, no git SHAs, no repo path.
 */
export function toSessionDetail(s: CloudSession): SessionDetail {
  const checks: Check[] = s.checks.map((c) => ({
    id: `${s.id}:${c.phase}:${c.kind}`,
    session_id: s.id,
    kind: c.kind,
    phase: c.phase,
    passed: c.passed,
    failed: c.failed,
    total: c.total,
    coverage_pct: c.coverage_pct,
    runtime_ms: c.runtime_ms,
    raw_output: null,
    cached: c.cached ? 1 : 0,
  }));
  const baseline = checks.filter((c) => c.phase === "baseline");
  const final = checks.filter((c) => c.phase === "final");
  const kinds = Array.from(new Set(checks.map((c) => c.kind)));
  const deltas: CheckDelta[] = kinds.map((kind) => {
    const b = baseline.find((c) => c.kind === kind) ?? null;
    const f = final.find((c) => c.kind === kind) ?? null;
    return {
      kind,
      baseline: b,
      final: f,
      passed_delta: (f?.passed ?? 0) - (b?.passed ?? 0),
      failed_delta: (f?.failed ?? 0) - (b?.failed ?? 0),
      coverage_delta: b?.coverage_pct != null && f?.coverage_pct != null ? f.coverage_pct - b.coverage_pct : null,
    };
  });
  // The client computed the breakdown with the scoring engine, from a base of
  // 100, so its sum is the score when the session itself stored none.
  const computed = Math.max(0, Math.min(100, 100 + s.score_breakdown.reduce((sum, b) => sum + b.delta, 0)));
  return {
    session: {
      id: s.id,
      repo_path: "",
      agent_name: s.agent_name,
      started_at: s.started_at,
      ended_at: s.ended_at,
      git_base_sha: null,
      git_head_sha: null,
      score: s.score,
      tokens: s.tokens,
      cost_usd: s.cost_usd,
      notes: null,
      task: s.task,
      cost_estimated: s.cost_source === "estimated" ? 1 : 0,
    },
    diff: {
      id: `${s.id}:diff`,
      session_id: s.id,
      files_changed: s.files_changed,
      lines_added: s.lines_added,
      lines_removed: s.lines_removed,
      patch: null,
    },
    baseline_checks: baseline,
    final_checks: final,
    deltas,
    regressions: s.regressions.map((r, i) => ({
      id: `${s.id}:r${i}`,
      session_id: s.id,
      description: r.description,
      file: null,
      hunk: null,
      severity: r.severity,
    })),
    score_breakdown: s.score_breakdown,
    score: s.score ?? computed,
    // A pushed summary carries the cost, its source label and the model, not
    // the per-source token counts or tool calls.
    usage: {
      cost_usd: s.cost_usd,
      cost_source: COST_SOURCES.has(s.cost_source ?? "") ? (s.cost_source as CostSource) : null,
      capture_source: null,
      model: s.model,
      token_source: null,
      input_tokens: null,
      output_tokens: null,
      cache_read_tokens: null,
      cache_write_tokens: null,
      sources: [],
      tool_calls: [],
    },
  };
}

const COST_SOURCES: ReadonlySet<string> = new Set<CostSource>(["reported", "priced", "manual", "unknown", "estimated"]);

export const fetchCloudSessionDetail = (id: string): Promise<SessionDetail> =>
  get<CloudSession>(`/session?org=${org()}&id=${encodeURIComponent(id)}`).then(toSessionDetail);

