/**
 * The normalised usage record every reader produces (DESIGN §5.3,
 * docs/designs/capture.md §3) and its storage in `agent_usage` and
 * `tool_calls`. Counts, names, durations and costs only: no reader ever
 * passes prompt, assistant or tool text through here.
 */
import crypto from "node:crypto";
import { all, type Db } from "../db/driver";
import type { AgentUsage, ParseStats, ToolCallStat, UsageSource } from "./usageTypes";

export { emptyParseStats, totalTokens } from "./usageTypes";
export type { AgentUsage, ParseStats, ToolCallStat, UsageSource } from "./usageTypes";

/**
 * Sources whose tool calls arrive one hook at a time while the session is
 * open (`addToolCall`): storing their usage row leaves those counts alone.
 */
const HOOK_TOOL_SOURCES: ReadonlySet<UsageSource> = new Set<UsageSource>(["cursor-hooks"]);

/**
 * Replaces a session's usage rows for the given sources (a retried worker
 * attempt must not add to the previous one's counts). Runs inside the
 * caller's transaction.
 */
export function storeUsage(db: Db, sessionId: string, rows: readonly AgentUsage[]): void {
  const sources = [...new Set(rows.map((r) => r.source))];
  for (const source of sources) {
    db.prepare("DELETE FROM agent_usage WHERE session_id = ? AND source = ?").run(sessionId, source);
    if (!HOOK_TOOL_SOURCES.has(source)) db.prepare("DELETE FROM tool_calls WHERE session_id = ? AND source = ?").run(sessionId, source);
  }
  const tools = new Map<string, ToolCallStat & { source: UsageSource }>();
  for (const r of rows) {
    db.prepare(
      "INSERT INTO agent_usage (id, session_id, source, agent_session_id, model, input_tokens, output_tokens, " +
        "cache_read_tokens, cache_write_tokens, cost_usd, cost_source, started_at, ended_at, active_ms, parse_stats) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        // Two rows of one source for the same agent session (an OTLP row read
        // twice) collapse into the newest.
        "ON CONFLICT (session_id, source, agent_session_id) DO UPDATE SET model = excluded.model, " +
        "input_tokens = excluded.input_tokens, output_tokens = excluded.output_tokens, " +
        "cache_read_tokens = excluded.cache_read_tokens, cache_write_tokens = excluded.cache_write_tokens, " +
        "cost_usd = excluded.cost_usd, cost_source = excluded.cost_source, started_at = excluded.started_at, " +
        "ended_at = excluded.ended_at, active_ms = excluded.active_ms, parse_stats = excluded.parse_stats"
    ).run(
      crypto.randomUUID(),
      sessionId,
      r.source,
      r.agentSessionId ?? "",
      r.model,
      r.inputTokens,
      r.outputTokens,
      r.cacheReadTokens,
      r.cacheWriteTokens,
      r.costUsd,
      r.costSource,
      r.startedAt,
      r.endedAt,
      r.activeMs,
      r.parseStats === null ? null : JSON.stringify(r.parseStats)
    );
    if (HOOK_TOOL_SOURCES.has(r.source)) continue;
    for (const t of r.toolCalls) {
      const key = `${r.source}\0${t.name}`;
      const prev = tools.get(key);
      if (prev === undefined) {
        tools.set(key, { ...t, source: r.source });
      } else {
        prev.count += t.count;
        prev.errors += t.errors;
        prev.totalMs = prev.totalMs === null && t.totalMs === null ? null : (prev.totalMs ?? 0) + (t.totalMs ?? 0);
      }
    }
  }
  for (const t of tools.values()) {
    db.prepare(
      "INSERT INTO tool_calls (session_id, source, tool_name, count, errors, total_ms) VALUES (?, ?, ?, ?, ?, ?)"
    ).run(sessionId, t.source, t.name, t.count, t.errors, t.totalMs === null ? null : Math.round(t.totalMs));
  }
}

/**
 * Adds tool calls to a session's counts for one source (Cursor's
 * `postToolUse` hooks arrive one at a time while the session is open).
 */
export function addToolCall(db: Db, sessionId: string, source: UsageSource, name: string, failed: boolean, durationMs: number | null): void {
  db.prepare(
    "INSERT INTO tool_calls (session_id, source, tool_name, count, errors, total_ms) VALUES (?, ?, ?, 1, ?, ?) " +
      "ON CONFLICT (session_id, source, tool_name) DO UPDATE SET count = count + 1, errors = errors + excluded.errors, " +
      "total_ms = CASE WHEN excluded.total_ms IS NULL THEN total_ms ELSE COALESCE(total_ms, 0) + excluded.total_ms END"
  ).run(sessionId, source, name, failed ? 1 : 0, durationMs === null ? null : Math.round(durationMs));
}

export interface UsageRow {
  source: string;
  agent_session_id: string;
  model: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  cost_usd: number | null;
  cost_source: string | null;
  started_at: string | null;
  ended_at: string | null;
  active_ms: number | null;
  parse_stats: ParseStats | null;
}

export interface ToolCallRow {
  source: string;
  tool_name: string;
  count: number;
  errors: number;
  total_ms: number | null;
}

/** Parse statistics as stored; anything unreadable is reported as absent. */
export function parseStoredStats(raw: string | null): ParseStats | null {
  if (raw === null) return null;
  try {
    const v = JSON.parse(raw) as ParseStats;
    return typeof v === "object" && v !== null && typeof v.linesRead === "number" ? v : null;
  } catch {
    return null;
  }
}

export function getUsageRows(db: Db, sessionId: string): UsageRow[] {
  return all<Omit<UsageRow, "parse_stats"> & { parse_stats: string | null }>(
    db,
    "SELECT source, agent_session_id, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, " +
      "cost_usd, cost_source, started_at, ended_at, active_ms, parse_stats FROM agent_usage WHERE session_id = ? ORDER BY source, agent_session_id",
    sessionId
  ).map((r) => ({ ...r, parse_stats: parseStoredStats(r.parse_stats) }));
}

export function getToolCallRows(db: Db, sessionId: string): ToolCallRow[] {
  return all<ToolCallRow>(
    db,
    "SELECT source, tool_name, count, errors, total_ms FROM tool_calls WHERE session_id = ? ORDER BY count DESC, tool_name",
    sessionId
  ).map((r) => ({ ...r }));
}
