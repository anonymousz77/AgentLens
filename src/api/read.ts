import { get, type Db } from "../db/driver";
import { isInitialized, openReadonlyDatabase } from "../db/database";
import {
  countSessions,
  listSessionOverview,
  listSessionPage,
  listSessionStats,
  getSessionById,
  getLatestSession,
  getDiff,
  getChecksByPhase,
  getRegressionsBySession,
} from "../db/sessions";
import { computeScore } from "../scoring/score";
import { detectRegressions } from "../scoring/regressions";
import { loadScoringConfig } from "../config";
import type { SessionPage, SessionPageQuery } from "./paging";
import { getToolCallRows, getUsageRows } from "../capture/usage";
import { buildSessionUsage } from "./usage";
import type { AgentStats, CheckDelta, CoverageOverTimePoint, ScoreOverTimePoint, SessionDetail, SessionSummary } from "./types";

function hasUsageTables(db: Db): boolean {
  return get(db, "SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'tool_calls'") !== undefined;
}

function openReadonlyDb(repoRoot: string): Db {
  return openReadonlyDatabase(repoRoot);
}

export function listSessionsSummary(repoRoot: string): SessionSummary[] {
  if (!isInitialized(repoRoot)) return [];

  const db = openReadonlyDb(repoRoot);
  try {
    return listSessionOverview(db).map((row) => ({
      id: row.id,
      agent_name: row.agent_name,
      started_at: row.started_at,
      ended_at: row.ended_at,
      score: row.score,
      files_changed: row.files_changed ?? 0,
      lines_added: row.lines_added ?? 0,
      lines_removed: row.lines_removed ?? 0,
      regressions_count: row.regressions_count,
      task: row.task,
      cost_estimated: row.cost_estimated,
    }));
  } finally {
    db.close();
  }
}

/** One page of the session list, sorted and filtered in the database. */
export function getSessionPage(repoRoot: string, query: SessionPageQuery): SessionPage {
  const empty: SessionPage = { sessions: [], total: 0, matched: 0, offset: query.offset, limit: query.limit };
  if (!isInitialized(repoRoot)) return empty;
  const db = openReadonlyDb(repoRoot);
  try {
    const { rows, total, matched } = listSessionPage(db, query);
    return {
      sessions: rows.map((row) => ({
        id: row.id,
        agent_name: row.agent_name,
        started_at: row.started_at,
        ended_at: row.ended_at,
        score: row.score,
        files_changed: row.files_changed,
        lines_added: row.lines_added,
        lines_removed: row.lines_removed,
        regressions_count: row.regressions_count,
        task: row.task,
        cost_estimated: row.cost_estimated,
      })),
      total,
      matched,
      offset: query.offset,
      limit: query.limit,
    };
  } finally {
    db.close();
  }
}

/** Number of recorded sessions (0 when Skry is not initialized). */
export function getSessionCount(repoRoot: string): number {
  if (!isInitialized(repoRoot)) return 0;
  const db = openReadonlyDb(repoRoot);
  try {
    return countSessions(db);
  } finally {
    db.close();
  }
}

export function getSessionDetail(
  repoRoot: string,
  sessionId: string | undefined
): SessionDetail | null {
  if (!isInitialized(repoRoot)) return null;

  const db = openReadonlyDb(repoRoot);
  try {
    const session =
      sessionId !== undefined
        ? getSessionById(db, sessionId)
        : getLatestSession(db);

    if (session === undefined) return null;

    const diff = getDiff(db, session.id) ?? null;
    const baseline = getChecksByPhase(db, session.id, "baseline");
    const final = getChecksByPhase(db, session.id, "final");
    const regressions = getRegressionsBySession(db, session.id);

    const allKinds = Array.from(
      new Set([...baseline.map((c) => c.kind), ...final.map((c) => c.kind)])
    );

    const deltas: CheckDelta[] = allKinds.map((kind) => {
      const b = baseline.find((c) => c.kind === kind) ?? null;
      const f = final.find((c) => c.kind === kind) ?? null;
      const coverage_delta =
        b !== null &&
        b.coverage_pct !== null &&
        f !== null &&
        f.coverage_pct !== null
          ? f.coverage_pct - b.coverage_pct
          : null;
      return {
        kind,
        baseline: b,
        final: f,
        passed_delta: (f?.passed ?? 0) - (b?.passed ?? 0),
        failed_delta: (f?.failed ?? 0) - (b?.failed ?? 0),
        coverage_delta,
      };
    });

    const config = loadScoringConfig(repoRoot);
    const { score, breakdown } = computeScore({ baseline, final }, config);

    return {
      session,
      diff,
      baseline_checks: baseline,
      final_checks: final,
      deltas,
      regressions,
      score_breakdown: breakdown,
      score,
      // A database not migrated to v5 yet has no usage tables.
      usage: hasUsageTables(db)
        ? buildSessionUsage(session, getUsageRows(db, session.id), getToolCallRows(db, session.id))
        : buildSessionUsage(session, [], []),
    };
  } finally {
    db.close();
  }
}

export function getStats(repoRoot: string): AgentStats {
  if (!isInitialized(repoRoot)) {
    return {
      sessions_count: 0,
      avg_score: null,
      total_regressions_caught: 0,
      avg_cost_usd: null,
      avg_tokens: null,
      score_over_time: [],
      coverage_over_time: [],
    };
  }

  const db = openReadonlyDb(repoRoot);
  try {
    // Oldest first, as the charts read them.
    const { rows, regressions } = listSessionStats(db);

    let scoreSum = 0;
    let scoreCount = 0;
    let costSum = 0;
    let costCount = 0;
    let tokenSum = 0;
    let tokenCount = 0;

    for (const row of rows) {
      if (row.score !== null) {
        scoreSum += row.score;
        scoreCount++;
      }
      if (row.cost_usd !== null) {
        costSum += row.cost_usd;
        costCount++;
      }
      if (row.tokens !== null) {
        tokenSum += row.tokens;
        tokenCount++;
      }
    }

    const score_over_time: ScoreOverTimePoint[] = rows.map((r) => ({
      started_at: r.started_at,
      score: r.score,
    }));

    const coverage_over_time: CoverageOverTimePoint[] = rows.map((r) => ({
      started_at: r.started_at,
      coverage_pct: r.final_coverage_pct,
    }));

    return {
      sessions_count: rows.length,
      avg_score: scoreCount > 0 ? scoreSum / scoreCount : null,
      total_regressions_caught: regressions,
      avg_cost_usd: costCount > 0 ? costSum / costCount : null,
      avg_tokens: tokenCount > 0 ? tokenSum / tokenCount : null,
      score_over_time,
      coverage_over_time,
    };
  } finally {
    db.close();
  }
}
