/**
 * Reads a session's OTLP rows into an `AgentUsage` with source
 * `claude-code-otel` (docs/designs/capture.md §7.1).
 *
 * Coverage: the receiver sees only requests made while it ran, so its
 * reported cost is the session's only when it is complete. With a readable
 * transcript, complete means every request id the transcript counted in the
 * window has an `api_request` event; when the transcript has no request ids,
 * every model has at least as many events as transcript responses. Without a
 * readable transcript there is nothing to compare with, and the events are
 * taken as they are. Metric sums carry no request ids: they are used only
 * for a session with no readable transcript and no events.
 */
import type { Db } from "../db/driver";
import { emptyParseStats, type AgentUsage, type ToolCallStat } from "../capture/usage";
import { eventsFor, pointsFor, type EventRow, type PointRow } from "./store";

export interface Window {
  startMs: number;
  endMs: number;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/** Whether the events cover the responses the transcript counted (null transcript: nothing to compare). */
export function covers(transcript: AgentUsage | null, events: readonly EventRow[]): boolean {
  if (transcript === null || transcript.parseStats?.failed) return true;
  const api = events.filter((e) => e.kind === "api_request");
  const ids = transcript.requestIds ?? [];
  if (ids.length > 0) {
    const seen = new Set(api.map((e) => e.request_id).filter((x): x is string => x !== null));
    return ids.every((id) => seen.has(id));
  }
  const byModel = new Map<string, number>();
  for (const e of api) if (e.model !== null) byModel.set(e.model, (byModel.get(e.model) ?? 0) + 1);
  return Object.entries(transcript.responsesByModel ?? {}).every(([model, n]) => (byModel.get(model) ?? 0) >= n);
}

function dominantModel(outByModel: Map<string, number>): string | null {
  let model: string | null = null;
  let best = -1;
  for (const [m, o] of [...outByModel].sort(([a], [b]) => (a < b ? -1 : 1))) if (o > best) [best, model] = [o, m];
  return model;
}

function fromEvents(sessionId: string, events: readonly EventRow[], transcript: AgentUsage | null): AgentUsage {
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let cost: number | null = 0;
  const outByModel = new Map<string, number>();
  const responsesByModel: Record<string, number> = {};
  const requestIds = new Set<string>();
  const tools = new Map<string, ToolCallStat>();
  for (const e of events) {
    if (e.kind === "api_request") {
      input += e.input_tokens ?? 0;
      output += e.output_tokens ?? 0;
      cacheRead += e.cache_read_tokens ?? 0;
      cacheWrite += e.cache_creation_tokens ?? 0;
      cost = cost === null || e.cost_usd === null ? null : cost + e.cost_usd;
      if (e.model !== null) {
        outByModel.set(e.model, (outByModel.get(e.model) ?? 0) + (e.output_tokens ?? 0));
        responsesByModel[e.model] = (responsesByModel[e.model] ?? 0) + 1;
      }
      if (e.request_id !== null) requestIds.add(e.request_id);
    } else if (e.tool_name !== null) {
      const t = tools.get(e.tool_name) ?? { name: e.tool_name, count: 0, errors: 0, totalMs: null };
      t.count++;
      if (e.success === 0) t.errors++;
      if (e.duration_ms !== null) t.totalMs = (t.totalMs ?? 0) + Math.round(e.duration_ms);
      tools.set(e.tool_name, t);
    }
  }
  const apiCount = Object.values(responsesByModel).reduce((a, b) => a + b, 0) + events.filter((e) => e.kind === "api_request" && e.model === null).length;
  const times = events.map((e) => e.time_ms);
  return {
    source: "claude-code-otel",
    agentSessionId: sessionId,
    model: dominantModel(outByModel),
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    costUsd: apiCount === 0 ? null : cost,
    costSource: apiCount === 0 || cost === null ? null : "reported",
    toolCalls: [...tools.values()].sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : 1)),
    startedAt: times.length ? iso(Math.min(...times)) : null,
    endedAt: times.length ? iso(Math.max(...times)) : null,
    activeMs: null,
    parseStats: { ...emptyParseStats(), linesRead: events.length },
    requestIds: [...requestIds].sort(),
    responsesByModel,
    complete: apiCount > 0 && covers(transcript, events),
  };
}

/**
 * Whether a delta point belongs to the window: the one its interval ends in,
 * (start, end]. Each point counts in exactly one of adjacent windows (turns,
 * continuations), never in both.
 */
function deltaIn(p: PointRow, window: Window): boolean {
  return p.end_ms > window.startMs && p.end_ms <= window.endMs;
}

/**
 * A delta point that started inside the window but ends after it: part of
 * its value is this window's, but it is counted in the next one, so the
 * window's sums are short.
 */
function straddlesEnd(p: PointRow, window: Window): boolean {
  return p.temporality === "delta" && p.start_ms < window.endMs && p.end_ms > window.endMs;
}

/**
 * The value a series contributed inside the window. Delta points are summed
 * when their interval ends in the window; a cumulative series contributes
 * its last value in the window minus its last value before it.
 */
function seriesValue(points: readonly PointRow[], window: Window): number {
  let total = 0;
  const cumulative = new Map<string, PointRow[]>();
  for (const p of points) {
    if (p.temporality === "delta") {
      if (deltaIn(p, window)) total += p.value;
    } else {
      const key = `${p.metric}|${p.type}|${p.model}|${p.start_ms}`;
      const list = cumulative.get(key) ?? [];
      list.push(p);
      cumulative.set(key, list);
    }
  }
  for (const list of cumulative.values()) {
    list.sort((a, b) => a.end_ms - b.end_ms);
    const inside = list.filter((p) => p.end_ms <= window.endMs);
    const last = inside.at(-1);
    if (last === undefined || last.end_ms < window.startMs) continue;
    const before = inside.filter((p) => p.end_ms < window.startMs).at(-1);
    total += Math.max(0, last.value - (before?.value ?? 0));
  }
  return total;
}

function fromPoints(sessionId: string, points: readonly PointRow[], window: Window): AgentUsage | null {
  const pick = (metric: "cost" | "tokens", type: string) => points.filter((p) => p.metric === metric && (metric === "cost" || p.type === type));
  const tokens = (type: string) => Math.round(seriesValue(pick("tokens", type), window));
  const costPoints = pick("cost", "");
  const tokenPoints = points.filter((p) => p.metric === "tokens");
  const relevant = (list: readonly PointRow[]) =>
    list.some((p) => (p.temporality === "delta" ? deltaIn(p, window) : p.end_ms >= window.startMs && p.start_ms <= window.endMs));
  if (!relevant(costPoints) && !relevant(tokenPoints)) return null;
  const outByModel = new Map<string, number>();
  for (const model of new Set(tokenPoints.map((p) => p.model))) {
    if (model === "") continue;
    outByModel.set(model, seriesValue(tokenPoints.filter((p) => p.model === model && p.type === "output"), window));
  }
  const hasCost = relevant(costPoints);
  return {
    source: "claude-code-otel",
    agentSessionId: sessionId,
    model: dominantModel(outByModel),
    inputTokens: tokens("input"),
    outputTokens: tokens("output"),
    cacheReadTokens: tokens("cacheRead"),
    cacheWriteTokens: tokens("cacheCreation"),
    costUsd: hasCost ? seriesValue(costPoints, window) : null,
    costSource: hasCost ? "reported" : null,
    toolCalls: [],
    startedAt: null,
    endedAt: null,
    activeMs: null,
    parseStats: { ...emptyParseStats(), linesRead: points.length },
    // A point split across the window's end leaves its share uncounted: the
    // sums are kept, but the cost is not taken as the session's.
    complete: hasCost && !points.some((p) => straddlesEnd(p, window)),
  };
}

/**
 * The OTLP usage of one agent session in a window, or null when the store has
 * nothing for it. `transcript` is the transcript reader's result for the same
 * session, used for the coverage check.
 */
export function readOtelUsage(db: Db, sessionId: string, window: Window, transcript: AgentUsage | null): AgentUsage | null {
  const events = eventsFor(db, sessionId, window);
  if (events.length > 0) return fromEvents(sessionId, events, transcript);
  if (transcript !== null && !transcript.parseStats?.failed) return null;
  return fromPoints(sessionId, pointsFor(db, sessionId), window);
}
