/**
 * Local session → `CloudSessionSummary`, the only shape `skry push` sends
 * (ADR-0008). It mirrors the server's strict schema (cloud/src/schema.ts);
 * cloud/test/contract.test.ts validates this module's output against it.
 *
 * Never included: patches, raw check output, file paths, the repository path,
 * hunk text, notes, git SHAs. Task text only when the policy allows it.
 */
import { createHash } from "node:crypto";
import type { Db } from "../db/driver";
import type { Check, CheckKind, RegressionSeverity } from "../types";
import type { BreakdownItem } from "../scoring/score";
import { keyedHash, scrubText, type FieldMode, type RedactionPolicy } from "./redact";

export const CLOUD_SCHEMA_VERSION = 1;

export interface CloudCheck {
  kind: CheckKind;
  phase: "baseline" | "final";
  passed: number;
  failed: number;
  total: number;
  coverage_pct: number | null;
  runtime_ms: number | null;
  cached: boolean;
}

export interface CloudUsage {
  tokens: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  cost_usd: number | null;
  cost_source: "reported" | "priced" | "manual" | "unknown" | "estimated" | null;
  active_ms: number | null;
}

export interface CloudSessionSummary {
  id: string;
  agent: string | null;
  model: string | null;
  started_at: string;
  ended_at: string | null;
  score: number | null;
  score_status: string | null;
  score_breakdown: Array<{ reason: string; delta: number }>;
  checks: CloudCheck[];
  diff: { files_changed: number; lines_added: number; lines_removed: number } | null;
  usage: CloudUsage | null;
  tool_calls: Array<{ tool: string; calls: number; errors: number; total_ms: number | null }>;
  regressions: Array<{ description: string; severity: RegressionSeverity }>;
  task: string | null;
  repo: string | null;
}

/** What push reads for one session (only fields that may be summarised). */
export interface LocalSession {
  id: string;
  agent_name: string | null;
  started_at: string;
  ended_at: string | null;
  score: number | null;
  tokens: number | null;
  cost_usd: number | null;
  cost_estimated: number;
  task: string | null;
  score_status: string | null;
  cost_source: string | null;
  diff: { files_changed: number; lines_added: number; lines_removed: number } | null;
  checks: Check[];
  regressions: Array<{ description: string; severity: RegressionSeverity }>;
  usage: Array<{
    model: string | null;
    input_tokens: number | null;
    output_tokens: number | null;
    cache_read_tokens: number | null;
    cache_write_tokens: number | null;
    cost_usd: number | null;
    cost_source: string | null;
    active_ms: number | null;
  }>;
  tool_calls: Array<{ tool_name: string; count: number; errors: number; total_ms: number | null }>;
}

function hasTable(db: Db, table: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined;
}

function columns(db: Db, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

/**
 * Ended sessions, oldest first. Capture columns and tables (schema v5) are
 * read when the database has them; sessions a capture worker has not
 * finished (open or pending) are skipped until it has.
 */
export function loadLocalSessions(db: Db): LocalSession[] {
  const sessionCols = columns(db, "sessions");
  const opt = (name: string) => (sessionCols.has(name) ? name : `NULL AS ${name}`);
  const pendingFilter = sessionCols.has("capture_state")
    ? "AND (capture_state IS NULL OR capture_state NOT IN ('open', 'pending'))"
    : "";
  const sessions = db
    .prepare(
      `SELECT id, agent_name, started_at, ended_at, score, tokens, cost_usd, cost_estimated, task,
              ${opt("score_status")}, ${opt("cost_source")}
         FROM sessions WHERE ended_at IS NOT NULL ${pendingFilter}
        ORDER BY started_at ASC, id ASC`
    )
    .all() as unknown as Array<Omit<LocalSession, "diff" | "checks" | "regressions" | "usage" | "tool_calls">>;

  const diffStmt = db.prepare(
    "SELECT files_changed, lines_added, lines_removed FROM diffs WHERE session_id = ? LIMIT 1"
  );
  const checkStmt = db.prepare(
    "SELECT * FROM checks WHERE session_id = ? ORDER BY phase, kind"
  );
  const regStmt = db.prepare(
    "SELECT description, severity FROM regressions WHERE session_id = ? ORDER BY rowid"
  );
  const usageStmt = hasTable(db, "agent_usage")
    ? db.prepare(
        `SELECT model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, cost_source, active_ms
           FROM agent_usage WHERE session_id = ? ORDER BY started_at, id`
      )
    : null;
  const toolStmt = hasTable(db, "tool_calls")
    ? db.prepare(
        `SELECT tool_name, SUM(count) AS count, SUM(errors) AS errors, SUM(total_ms) AS total_ms
           FROM tool_calls WHERE session_id = ? GROUP BY tool_name ORDER BY tool_name`
      )
    : null;

  return sessions.map((s) => ({
    ...s,
    diff: (diffStmt.get(s.id) as LocalSession["diff"] | undefined) ?? null,
    checks: checkStmt.all(s.id) as unknown as Check[],
    regressions: regStmt.all(s.id) as unknown as LocalSession["regressions"],
    usage: (usageStmt?.all(s.id) ?? []) as unknown as LocalSession["usage"],
    tool_calls: (toolStmt?.all(s.id) ?? []) as unknown as LocalSession["tool_calls"],
  }));
}

export interface SummaryContext {
  policy: RedactionPolicy;
  salt: string | null;
  /** Normalised remote URL of the repository, or null without a remote. */
  remoteUrl: string | null;
  /** Score breakdown for the session's checks (computeScore with the repo's scoring config). */
  breakdown: (baseline: Check[], final: Check[]) => BreakdownItem[];
}

const COST_SOURCES = new Set(["reported", "priced", "manual", "unknown", "estimated"]);
const LIMITS = { text: 2000, reason: 200, description: 300, agent: 64, model: 128, tool: 64, breakdown: 32, regressions: 50, tools: 100 };

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function field(value: string | null, mode: FieldMode, max: number, salt: string | null): string | null {
  if (value === null || value.trim() === "" || mode === "drop") return null;
  if (mode === "hash") return keyedHash(value, salt);
  return clip(scrubText(value.trim()), max);
}

const nonNeg = (n: number | null | undefined): number | null =>
  typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : null;
const nonNegInt = (n: number | null | undefined): number | null => {
  const v = nonNeg(n);
  return v === null ? null : Math.round(v);
};
const sumOrNull = (values: Array<number | null>): number | null => {
  const present = values.filter((v): v is number => v !== null);
  return present.length === 0 ? null : present.reduce((a, b) => a + b, 0);
};

function usageOf(s: LocalSession): CloudUsage | null {
  const rows = s.usage;
  const input = sumOrNull(rows.map((r) => nonNegInt(r.input_tokens)));
  const output = sumOrNull(rows.map((r) => nonNegInt(r.output_tokens)));
  const cacheRead = sumOrNull(rows.map((r) => nonNegInt(r.cache_read_tokens)));
  const cacheWrite = sumOrNull(rows.map((r) => nonNegInt(r.cache_write_tokens)));
  const tokens = nonNegInt(s.tokens) ?? sumOrNull([input, output]);
  const cost = nonNeg(s.cost_usd) ?? sumOrNull(rows.map((r) => nonNeg(r.cost_usd)));
  const source =
    (s.cost_source && COST_SOURCES.has(s.cost_source) ? s.cost_source : null) ??
    rows.map((r) => r.cost_source).find((c): c is string => c !== null && COST_SOURCES.has(c)) ??
    (cost === null ? null : s.cost_estimated ? "estimated" : "priced");
  const active = sumOrNull(rows.map((r) => nonNegInt(r.active_ms)));
  if ([tokens, input, output, cacheRead, cacheWrite, cost, active].every((v) => v === null)) return null;
  return {
    tokens,
    input_tokens: input,
    output_tokens: output,
    cache_read_tokens: cacheRead,
    cache_write_tokens: cacheWrite,
    cost_usd: cost === null ? null : Math.round(cost * 1e6) / 1e6,
    cost_source: source as CloudUsage["cost_source"],
    active_ms: active,
  };
}

const isoOrNull = (t: string | null): string | null => {
  if (t === null) return null;
  const ms = Date.parse(t);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
};

/** Builds the summary with keys in the server schema's order (stable JSON). */
export function toSummary(s: LocalSession, ctx: SummaryContext): CloudSessionSummary {
  const { policy, salt } = ctx;
  const baseline = s.checks.filter((c) => c.phase === "baseline");
  const final = s.checks.filter((c) => c.phase === "final");
  const model = s.usage.map((u) => u.model).find((m): m is string => typeof m === "string" && m.trim() !== "") ?? null;

  let task: string | null = null;
  if (s.task !== null && s.task.trim() !== "" && policy.task !== "drop") {
    task = policy.task === "hash" ? keyedHash(s.task, salt) : clip(scrubText(s.task.trim()), LIMITS.text);
  }

  let repo: string | null = null;
  if (ctx.remoteUrl !== null && policy.repo === "hash") {
    repo = salt
      ? keyedHash(ctx.remoteUrl, salt)
      : `sha256:${createHash("sha256").update(ctx.remoteUrl, "utf8").digest("hex")}`;
  }

  const score = nonNeg(s.score);
  return {
    id: s.id,
    agent: field(s.agent_name, policy.agent, LIMITS.agent, salt),
    model: field(model, policy.model, LIMITS.model, salt),
    started_at: isoOrNull(s.started_at) ?? new Date(0).toISOString(),
    ended_at: isoOrNull(s.ended_at),
    score: score === null ? null : Math.min(100, score),
    score_status: s.score_status !== null && /^[a-z-]{1,32}$/.test(s.score_status) ? s.score_status : null,
    score_breakdown: ctx
      .breakdown(baseline, final)
      .slice(0, LIMITS.breakdown)
      .map((b) => ({ reason: clip(scrubText(b.reason), LIMITS.reason), delta: Math.max(-1000, Math.min(1000, b.delta)) })),
    checks: s.checks.slice(0, 8).map((c) => ({
      kind: c.kind,
      phase: c.phase,
      passed: Math.max(0, Math.round(c.passed)),
      failed: Math.max(0, Math.round(c.failed)),
      total: Math.max(0, Math.round(c.total)),
      coverage_pct: c.coverage_pct === null ? null : Math.max(0, Math.min(100, c.coverage_pct)),
      runtime_ms: nonNegInt(c.runtime_ms),
      cached: c.cached === 1,
    })),
    diff: s.diff
      ? {
          files_changed: Math.max(0, s.diff.files_changed),
          lines_added: Math.max(0, s.diff.lines_added),
          lines_removed: Math.max(0, s.diff.lines_removed),
        }
      : null,
    usage: usageOf(s),
    tool_calls: s.tool_calls.slice(0, LIMITS.tools).map((t) => ({
      tool: clip(scrubText(t.tool_name), LIMITS.tool),
      calls: Math.max(0, Math.round(t.count)),
      errors: Math.max(0, Math.round(t.errors)),
      total_ms: nonNegInt(t.total_ms),
    })),
    regressions: s.regressions.slice(0, LIMITS.regressions).map((r) => ({
      description: policy.regressions === "drop" ? `${r.severity} regression` : clip(scrubText(r.description), LIMITS.description),
      severity: r.severity,
    })),
    task,
    repo,
  };
}

export function summaryHash(summary: CloudSessionSummary): string {
  return createHash("sha256").update(JSON.stringify(summary), "utf8").digest("hex");
}

/**
 * The normalised form of a git remote: host and path, lower-case host, no
 * scheme, credentials, port, `.git` suffix or trailing slash, so the SSH and
 * HTTPS remotes of one repository give the same fingerprint.
 */
export function normaliseRemote(url: string): string | null {
  const trimmed = url.trim();
  // Empty, or a local path (Windows drive or backslashes): no identity worth grouping by.
  if (trimmed === "" || /^[A-Za-z]:/.test(trimmed) || trimmed.includes("\\")) return null;
  let host: string;
  let pathPart: string;
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/\/)(.+)$/.exec(trimmed);
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      host = u.hostname;
      pathPart = u.pathname;
    } catch {
      return null;
    }
  } else if (scp) {
    host = scp[1]!;
    pathPart = scp[2]!;
  } else {
    return null; // a local path: no identity worth grouping by
  }
  const cleanPath = pathPart.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/i, "");
  if (host === "" || cleanPath === "") return null;
  return `${host.toLowerCase()}/${cleanPath}`;
}
