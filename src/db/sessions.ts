import crypto from "node:crypto";
import { all, get, type Db } from "./driver";
import type { SessionPageQuery } from "../api/paging";
import type {
  Check,
  CheckKind,
  CheckPhase,
  Diff,
  JudgeScore,
  Regression,
  RegressionSeverity,
  Session,
} from "../types";

export interface InsertSessionParams {
  repo_path: string;
  agent_name: string | null;
  git_base_sha: string | null;
  notes: string | null;
  task?: string | null;
}

export interface UpdateSessionParams {
  id: string;
  ended_at: string;
  git_head_sha: string | null;
}

export interface InsertDiffParams {
  session_id: string;
  files_changed: number;
  lines_added: number;
  lines_removed: number;
  patch: string;
}

export interface SessionListRow {
  id: string;
  agent_name: string | null;
  started_at: string;
  ended_at: string | null;
  score: number | null;
  files_changed: number | null;
  lines_added: number | null;
  lines_removed: number | null;
  task: string | null;
  cost_estimated: number;
}

export interface InsertRegressionParams {
  session_id: string;
  description: string;
  file: string | null;
  hunk: string | null;
  severity: RegressionSeverity;
}

export function insertSession(
  db: Db,
  params: InsertSessionParams
): string {
  const id = crypto.randomUUID();
  const started_at = new Date().toISOString();
  db.prepare(
    "INSERT INTO sessions (id, repo_path, agent_name, started_at, git_base_sha, notes, task) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?)"
  ).run(
    id,
    params.repo_path,
    params.agent_name,
    started_at,
    params.git_base_sha,
    params.notes,
    params.task ?? null
  );
  return id;
}

export function updateSession(
  db: Db,
  params: UpdateSessionParams
): void {
  db.prepare(
    "UPDATE sessions SET ended_at = ?, git_head_sha = ?, live_pid = NULL WHERE id = ?"
  ).run(params.ended_at, params.git_head_sha, params.id);
}

/**
 * Ends a session whose agent never started (`skry run` could not spawn it):
 * no final checks, no diff, no score; `ended_reason` says why.
 */
export function endUnstartedSession(db: Db, id: string, reason: string, endedAt: string = new Date().toISOString()): void {
  db.prepare("UPDATE sessions SET ended_at = ?, ended_reason = ?, live_pid = NULL WHERE id = ?").run(endedAt, reason, id);
}

/**
 * Marks a session as held open by a running `skry run` or `skry watch`
 * process, so agent hooks leave it alone (capture design §5.2).
 */
export function setLivePid(db: Db, id: string, pid: number): void {
  db.prepare("UPDATE sessions SET live_pid = ? WHERE id = ?").run(pid, id);
}

export function insertDiff(
  db: Db,
  params: InsertDiffParams
): string {
  const id = crypto.randomUUID();
  db.prepare(
    "INSERT INTO diffs (id, session_id, files_changed, lines_added, lines_removed, patch) " +
      "VALUES (?, ?, ?, ?, ?, ?)"
  ).run(
    id,
    params.session_id,
    params.files_changed,
    params.lines_added,
    params.lines_removed,
    params.patch
  );
  return id;
}

export interface InsertCheckParams {
  session_id: string;
  kind: CheckKind;
  phase: CheckPhase;
  passed: number;
  failed: number;
  total: number;
  coverage_pct: number | null;
  runtime_ms: number;
  raw_output: string;
  /** True when the result came from the check cache. */
  cached?: boolean;
  timed_out?: boolean;
  start_failed?: boolean;
  unparsed?: boolean;
  /** Exit code of the check command; omitted when unknown. */
  exit_code?: number | null;
}

export function insertCheck(
  db: Db,
  params: InsertCheckParams
): string {
  const id = crypto.randomUUID();
  db.prepare(
    "INSERT INTO checks (id, session_id, kind, phase, passed, failed, total, coverage_pct, runtime_ms, raw_output, cached, timed_out, start_failed, unparsed, exit_code) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run(
    id,
    params.session_id,
    params.kind,
    params.phase,
    params.passed,
    params.failed,
    params.total,
    params.coverage_pct ?? null,
    params.runtime_ms,
    params.raw_output,
    params.cached ? 1 : 0,
    params.timed_out ? 1 : 0,
    params.start_failed ? 1 : 0,
    params.unparsed ? 1 : 0,
    params.exit_code ?? null
  );
  return id;
}

export function getChecksByPhase(
  db: Db,
  sessionId: string,
  phase: CheckPhase
): Check[] {
  return all<Check>(db, "SELECT * FROM checks WHERE session_id = ? AND phase = ?", sessionId, phase);
}

export function listSessions(db: Db): SessionListRow[] {
  return all<SessionListRow>(db, "SELECT s.id, s.agent_name, s.started_at, s.ended_at, s.score, " +
        "s.task, s.cost_estimated, " +
        "d.files_changed, d.lines_added, d.lines_removed " +
        "FROM sessions s " +
        "LEFT JOIN diffs d ON d.session_id = s.id " +
        "ORDER BY s.started_at DESC");
}

export interface SessionOverviewRow extends SessionListRow {
  tokens: number | null;
  cost_usd: number | null;
  regressions_count: number;
  /** Final coverage: the final `coverage` check when there is one, else the final test check's coverage. */
  final_coverage_pct: number | null;
}

/**
 * Every session with its diff stats, regression count and final coverage
 * (newest first), in three set-based queries instead of per-session lookups.
 * The dashboard list and stats both read this.
 */
export function listSessionOverview(db: Db): SessionOverviewRow[] {
  const rows = all<Omit<SessionOverviewRow, "regressions_count" | "final_coverage_pct">>(
    db,
    "SELECT s.id, s.agent_name, s.started_at, s.ended_at, s.score, s.task, s.cost_estimated, " +
      "s.tokens, s.cost_usd, d.files_changed, d.lines_added, d.lines_removed " +
      "FROM sessions s LEFT JOIN diffs d ON d.session_id = s.id " +
      "ORDER BY s.started_at DESC"
  );
  const regressions = new Map<string, number>();
  for (const r of all<{ session_id: string; n: number }>(
    db,
    "SELECT session_id, COUNT(*) AS n FROM regressions GROUP BY session_id"
  )) {
    regressions.set(r.session_id, r.n);
  }
  const coverage = finalCoverageBySession(db);
  // Explicit literals: spreading the driver's null-prototype rows is several
  // times slower at 10k sessions (bench/api.bench.ts).
  return rows.map((row) => ({
    id: row.id,
    agent_name: row.agent_name,
    started_at: row.started_at,
    ended_at: row.ended_at,
    score: row.score,
    task: row.task,
    cost_estimated: row.cost_estimated,
    tokens: row.tokens,
    cost_usd: row.cost_usd,
    files_changed: row.files_changed,
    lines_added: row.lines_added,
    lines_removed: row.lines_removed,
    regressions_count: regressions.get(row.id) ?? 0,
    final_coverage_pct: coverage.get(row.id) ?? null,
  }));
}

/**
 * Final coverage per session: the first final `coverage` check wins, even
 * without a value; otherwise the first final test check that has one.
 * Insertion order is rowid order.
 */
function finalCoverageBySession(db: Db): Map<string, number | null> {
  const coverage = new Map<string, { fromCoverageCheck: boolean; pct: number | null }>();
  for (const c of all<{ session_id: string; kind: string; coverage_pct: number | null }>(
    db,
    "SELECT session_id, kind, coverage_pct FROM checks " +
      "WHERE phase = 'final' AND kind IN ('coverage', 'test') ORDER BY rowid"
  )) {
    const seen = coverage.get(c.session_id);
    if (c.kind === "coverage") {
      if (seen === undefined || !seen.fromCoverageCheck) {
        coverage.set(c.session_id, { fromCoverageCheck: true, pct: c.coverage_pct });
      }
    } else if (seen === undefined && c.coverage_pct !== null) {
      coverage.set(c.session_id, { fromCoverageCheck: false, pct: c.coverage_pct });
    }
  }
  return new Map([...coverage].map(([id, c]) => [id, c.pct]));
}

/** What the dashboard's stats need per session, oldest first. */
export interface SessionStatsRow {
  started_at: string;
  score: number | null;
  tokens: number | null;
  cost_usd: number | null;
  final_coverage_pct: number | null;
}

export function listSessionStats(db: Db): { rows: SessionStatsRow[]; regressions: number } {
  const coverage = finalCoverageBySession(db);
  const rows = all<{ id: string; started_at: string; score: number | null; tokens: number | null; cost_usd: number | null }>(
    db,
    "SELECT id, started_at, score, tokens, cost_usd FROM sessions ORDER BY started_at ASC, rowid ASC"
  ).map((r) => ({
    started_at: r.started_at,
    score: r.score,
    tokens: r.tokens,
    cost_usd: r.cost_usd,
    final_coverage_pct: coverage.get(r.id) ?? null,
  }));
  const regressions = get<{ n: number }>(db, "SELECT COUNT(*) AS n FROM regressions")?.n ?? 0;
  return { rows, regressions };
}

/** One page of the session list for the dashboard (sorting and filtering in SQL). */
export interface SessionPageRows {
  rows: Array<{
    id: string;
    agent_name: string | null;
    started_at: string;
    ended_at: string | null;
    score: number | null;
    task: string | null;
    cost_estimated: number;
    files_changed: number;
    lines_added: number;
    regressions_count: number;
    lines_removed: number;
  }>;
  total: number;
  matched: number;
}

const REGRESSION_COUNTS = "LEFT JOIN (SELECT session_id, COUNT(*) AS n FROM regressions GROUP BY session_id) r ON r.session_id = s.id";
const DIFFS = "LEFT JOIN diffs d ON d.session_id = s.id";
/** Joins the ordering step needs for each sort column. */
const PAGE_JOINS: Record<SessionPageQuery["sort"], string> = {
  started_at: "",
  score: "",
  files_changed: DIFFS,
  lines_added: DIFFS,
  regressions_count: REGRESSION_COUNTS,
};

const PAGE_ORDER: Record<SessionPageQuery["sort"], string> = {
  started_at: "s.started_at",
  score: "s.score",
  files_changed: "COALESCE(d.files_changed, 0)",
  lines_added: "COALESCE(d.lines_added, 0)",
  regressions_count: "COALESCE(r.n, 0)",
};

/**
 * Sessions matching `query.q` (agent name or id, case-insensitive across
 * Unicode, the same rule as the demo's `pageSessions`), ordered by
 * `query.sort` then id in the same direction; missing values sort lowest.
 *
 * Two steps keep deep pages cheap: the ordering runs over ids and the sort
 * column only (joining diffs or regressions only when sorting by them), and
 * the full rows are read for the page's ids alone.
 */
export function listSessionPage(db: Db, query: SessionPageQuery): SessionPageRows {
  const dir = query.dir === "asc" ? "ASC" : "DESC";
  const needle = query.q.toLowerCase();
  const where =
    query.q === "" ? "" : "WHERE (instr(skry_fold(COALESCE(s.agent_name, '')), ?) > 0 OR instr(skry_fold(s.id), ?) > 0)";
  const whereParams = query.q === "" ? [] : [needle, needle];
  const joins = PAGE_JOINS[query.sort];
  // No window count here: it would make SQLite read every row even for the
  // first page, which the started_at index otherwise serves directly.
  const page = all<{ id: string }>(
    db,
    `SELECT s.id FROM sessions s ${joins} ${where} ` +
      `ORDER BY ${PAGE_ORDER[query.sort]} ${dir}, s.id ${dir} LIMIT ? OFFSET ?`,
    ...whereParams,
    query.limit,
    query.offset
  );
  const total = countSessions(db);
  const matched =
    query.q === "" ? total : get<{ n: number }>(db, `SELECT COUNT(*) AS n FROM sessions s ${where}`, ...whereParams)?.n ?? 0;
  if (page.length === 0) return { rows: [], total, matched };

  const ids = page.map((p) => p.id);
  const marks = ids.map(() => "?").join(", ");
  const byId = new Map(
    all<SessionPageRows["rows"][number]>(
      db,
      "SELECT s.id, s.agent_name, s.started_at, s.ended_at, s.score, s.task, s.cost_estimated, " +
        "COALESCE(d.files_changed, 0) AS files_changed, COALESCE(d.lines_added, 0) AS lines_added, " +
        "COALESCE(d.lines_removed, 0) AS lines_removed, " +
        "(SELECT COUNT(*) FROM regressions r WHERE r.session_id = s.id) AS regressions_count " +
        `FROM sessions s LEFT JOIN diffs d ON d.session_id = s.id WHERE s.id IN (${marks})`,
      ...ids
    ).map((row) => [row.id, row])
  );
  const rows = ids.map((id) => byId.get(id)).filter((r): r is SessionPageRows["rows"][number] => r !== undefined);
  return { rows, total, matched };
}

/** Number of recorded sessions. */
export function countSessions(db: Db): number {
  return get<{ n: number }>(db, "SELECT COUNT(*) AS n FROM sessions")?.n ?? 0;
}

export function getDiff(
  db: Db,
  sessionId: string
): Diff | undefined {
  return get<Diff>(db, "SELECT * FROM diffs WHERE session_id = ?", sessionId);
}

export function insertRegression(
  db: Db,
  params: InsertRegressionParams
): string {
  const id = crypto.randomUUID();
  db.prepare(
    "INSERT INTO regressions (id, session_id, description, file, hunk, severity) " +
      "VALUES (?, ?, ?, ?, ?, ?)"
  ).run(
    id,
    params.session_id,
    params.description,
    params.file,
    params.hunk,
    params.severity
  );
  return id;
}

export function updateSessionScore(
  db: Db,
  sessionId: string,
  score: number
): void {
  db.prepare("UPDATE sessions SET score = ? WHERE id = ?").run(score, sessionId);
}

export function updateSessionCost(
  db: Db,
  sessionId: string,
  tokens: number | null,
  cost_usd: number | null,
  cost_estimated: 0 | 1 = 1,
  cost_source: "reported" | "priced" | "manual" | "unknown" | "estimated" | null = null
): void {
  db
    .prepare("UPDATE sessions SET tokens = ?, cost_usd = ?, cost_estimated = ?, cost_source = ? WHERE id = ?")
    .run(tokens, cost_usd, cost_estimated, cost_source ?? (cost_estimated === 1 ? "estimated" : null), sessionId);
}

export function getSessionById(
  db: Db,
  id: string
): Session | undefined {
  return get<Session>(db, "SELECT * FROM sessions WHERE id = ?", id);
}

/**
 * A session by full id or by a unique prefix of at least 4 characters (the
 * 8-character `#1a2b3c4d` Skry prints). Throws when nothing matches, and
 * lists the matches when the prefix is ambiguous.
 */
export function resolveSession(db: Db, id: string): Session {
  const exact = getSessionById(db, id);
  if (exact) return exact;
  if (!/^[0-9a-f-]{4,36}$/i.test(id)) throw new Error(`Session not found: ${id}`);
  const rows = all<Session>(db, "SELECT * FROM sessions WHERE id LIKE ? ORDER BY started_at DESC LIMIT 11", `${id.toLowerCase()}%`);
  if (rows.length === 0) throw new Error(`Session not found: ${id}`);
  if (rows.length > 1) {
    const shown = rows.slice(0, 10).map((s) => `  ${s.id}  ${s.started_at}${s.agent_name ? `  ${s.agent_name}` : ""}`);
    const more = rows.length > 10 ? "\n  ..." : "";
    throw new Error(`Session id ${id} is ambiguous; it matches:\n${shown.join("\n")}${more}\nGive more characters.`);
  }
  return rows[0]!;
}

export function getLatestSession(
  db: Db
): Session | undefined {
  return get<Session>(db, "SELECT * FROM sessions ORDER BY started_at DESC LIMIT 1");
}

export function getRegressionsBySession(
  db: Db,
  sessionId: string
): Regression[] {
  return all<Regression>(db, "SELECT * FROM regressions WHERE session_id = ? ORDER BY severity, description", sessionId);
}

export interface InsertJudgeScoreParams {
  session_id: string;
  dimension: string;
  score: number;
  confidence: number;
  rationale: string | null;
}

export function insertJudgeScore(
  db: Db,
  params: InsertJudgeScoreParams
): string {
  const id = crypto.randomUUID();
  db.prepare(
    "INSERT INTO judge_scores (id, session_id, dimension, score, confidence, rationale) " +
      "VALUES (?, ?, ?, ?, ?, ?)"
  ).run(
    id,
    params.session_id,
    params.dimension,
    params.score,
    params.confidence,
    params.rationale
  );
  return id;
}

export function getJudgeScoresBySession(
  db: Db,
  sessionId: string
): JudgeScore[] {
  return all<JudgeScore>(db, "SELECT * FROM judge_scores WHERE session_id = ?", sessionId);
}

export interface AgentSessionRow {
  agent_name: string;
  score: number | null;
  cost_usd: number | null;
}

/** Fetch all sessions that have an agent_name set, for use in agent comparison. */
export function getAgentSessions(db: Db): AgentSessionRow[] {
  return all<AgentSessionRow>(db, "SELECT agent_name, score, cost_usd FROM sessions WHERE agent_name IS NOT NULL ORDER BY started_at DESC");
}
