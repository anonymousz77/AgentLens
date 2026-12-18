/**
 * Codex CLI rollout reader (docs/designs/capture.md §7.2).
 *
 * Checked against openai/codex at 7af45f7 (December 2026;
 * `codex-rs/history/src/rollout_payload.rs`, `codex-rs/protocol/src/protocol.rs`):
 *
 * - Rollouts live at `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl`
 *   (`CODEX_HOME` defaults to `~/.codex`), shared by every repository. Idle
 *   rollouts may be compressed to `.jsonl.zst`; resuming one writes the plain
 *   `.jsonl` again, so lines are also limited to the run's time span.
 * - Every line is `{ timestamp, type, payload }`. `session_meta` carries the
 *   session id and `cwd`; `turn_context` the model; `token_usage_record` one
 *   completed response's `usage` with its `response_id` and `model`;
 *   `event_msg` with `payload.type: "token_count"` carries
 *   `info.last_token_usage` (that response) and `info.total_token_usage`
 *   (cumulative). Older rollouts have only the latter.
 * - `TokenUsage.input_tokens` includes `cached_input_tokens` and
 *   `cache_write_input_tokens` (both are details of the input), and
 *   `output_tokens` includes reasoning.
 * - Tool calls are `response_item` payloads: `function_call` and
 *   `custom_tool_call` (`name`, `call_id`), `local_shell_call`,
 *   `web_search_call`, `tool_search_call`. Rollouts record no success flag or
 *   duration for them, so only counts are kept.
 *
 * Totals come from per-response usage, never from cumulative totals summed. A
 * `token_count` event repeats the last usage when only rate limits changed;
 * it is counted only when the cumulative total moved. Only structural fields
 * are read: no message, reasoning, argument or output text.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readLines } from "./lines";
import { emptyParseStats, type AgentUsage, type ParseStats, type ToolCallStat } from "./usage";

export function codexHome(env: NodeJS.ProcessEnv = process.env): string {
  const v = env["CODEX_HOME"];
  return v && path.isAbsolute(v) ? v : path.join(os.homedir(), ".codex");
}

/** Plain rollout files under `<home>/sessions`, with their sizes. */
export function listRollouts(home: string): Map<string, number> {
  const out = new Map<string, number>();
  const root = path.join(home, "sessions");
  const walk = (dir: string, depth: number) => {
    if (depth > 6) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (e.isFile() && e.name.startsWith("rollout-") && e.name.endsWith(".jsonl")) {
        try {
          out.set(p, fs.statSync(p).size);
        } catch {
          /* removed meanwhile */
        }
      }
    }
  };
  walk(root, 0);
  return out;
}

/** Whether `child` is `parent` or inside it, by real path (case-insensitive on Windows). */
export function isInside(parent: string, child: string): boolean {
  // A path that no longer exists (a deleted working directory) is resolved
  // through its nearest existing ancestor, so links and Windows short names
  // (RUNNER~1) expand on both sides alike.
  const real = (p: string) => {
    let head = path.resolve(p);
    const rest: string[] = [];
    for (;;) {
      try {
        return path.join(fs.realpathSync.native(head), ...rest);
      } catch {
        const up = path.dirname(head);
        if (up === head) return path.resolve(p);
        rest.unshift(path.basename(head));
        head = up;
      }
    }
  };
  let a = real(parent);
  let b = real(child);
  if (process.platform === "win32") {
    a = a.toLowerCase();
    b = b.toLowerCase();
  }
  const rel = path.relative(a, b);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

interface Usage {
  input: number;
  cached: number;
  cacheWrite: number;
  output: number;
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
}

function usageOf(v: unknown): Usage | null {
  if (typeof v !== "object" || v === null) return null;
  const u = v as Record<string, unknown>;
  if (typeof u["input_tokens"] !== "number" && typeof u["output_tokens"] !== "number") return null;
  return { input: num(u["input_tokens"]), cached: num(u["cached_input_tokens"]), cacheWrite: num(u["cache_write_input_tokens"]), output: num(u["output_tokens"]) };
}

const TOOL_TYPES: Record<string, string | null> = {
  function_call: null,
  custom_tool_call: null,
  local_shell_call: "local_shell",
  web_search_call: "web_search",
  tool_search_call: "tool_search",
};
const TOOL_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$/;

export interface CodexReadOptions {
  /** Bytes before this offset were there before the run: read for context, not counted. */
  fromOffset?: number;
  /** Only lines whose timestamp is inside this span are counted. */
  window: { startMs: number; endMs: number };
  /** The rollout counts only if its working directory is inside this repository (null: any, for a file the user named). */
  repoRoot: string | null;
  /**
   * Response ids already counted from other rollouts of the same run (a
   * subagent's thread and its parent's); shared and updated across calls.
   */
  seenResponses?: Set<string>;
}

/** Reads one rollout; null when it belongs to another directory or has nothing to count. */
export async function readCodexRollout(file: string, opts: CodexReadOptions): Promise<AgentUsage | null> {
  const stats: ParseStats = { ...emptyParseStats(), files: 1 };
  const skip = (t: string) => {
    if (Object.keys(stats.skippedByType).length < 64 || t in stats.skippedByType) stats.skippedByType[t] = (stats.skippedByType[t] ?? 0) + 1;
  };
  let sessionId: string | null = null;
  let cwd: string | null = null;
  let model: string | null = null;
  let prevTotal: number | null = null;
  const records = new Map<string, { usage: Usage; model: string | null; at: number }>();
  const counts: Array<{ usage: Usage; model: string | null; at: number }> = [];
  const tools = new Map<string, { name: string; at: number }>();
  let first = Infinity;
  let last = -Infinity;
  let sawRecords = false;
  const offset = opts.fromOffset ?? 0;

  const handle = (line: string, counting: boolean) => {
    stats.linesRead++;
    let rec: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("shape");
      rec = parsed as Record<string, unknown>;
    } catch {
      stats.malformed++;
      return;
    }
    const type = rec["type"];
    const payload = rec["payload"];
    if (typeof type !== "string" || typeof payload !== "object" || payload === null) {
      stats.malformed++;
      return;
    }
    const p = payload as Record<string, unknown>;
    const at = typeof rec["timestamp"] === "string" ? Date.parse(rec["timestamp"]) : NaN;
    const inWindow = !Number.isNaN(at) && at >= opts.window.startMs && at <= opts.window.endMs;
    if (type === "session_meta") {
      const id = typeof p["session_id"] === "string" ? p["session_id"] : typeof p["id"] === "string" ? p["id"] : null;
      if (sessionId === null && id !== null && /^[A-Za-z0-9._:-]{1,128}$/.test(id)) sessionId = id;
      if (cwd === null && typeof p["cwd"] === "string") cwd = p["cwd"];
      return;
    }
    if (type === "turn_context") {
      if (typeof p["model"] === "string") model = p["model"];
      if (cwd === null && typeof p["cwd"] === "string") cwd = p["cwd"];
      return;
    }
    // Cumulative totals are tracked over the whole file, counted or not.
    let tokenCount: Usage | null = null;
    if (type === "event_msg" && p["type"] === "token_count") {
      const info = p["info"];
      if (typeof info === "object" && info !== null) {
        const i = info as Record<string, unknown>;
        const total = typeof i["total_token_usage"] === "object" && i["total_token_usage"] !== null ? num((i["total_token_usage"] as Record<string, unknown>)["total_tokens"]) : null;
        const moved = total === null || total !== prevTotal;
        if (total !== null) prevTotal = total;
        if (moved) tokenCount = usageOf(i["last_token_usage"]);
      }
    }
    if (!counting) return;
    if (!inWindow) {
      stats.outOfWindow++;
      return;
    }
    first = Math.min(first, at);
    last = Math.max(last, at);
    if (type === "token_usage_record") {
      const u = usageOf(p["usage"]);
      // A record without a response id is keyed by its line: unique in this
      // file only, so it never enters the run-wide set below.
      const real = typeof p["response_id"] === "string" && p["response_id"].length > 0;
      const id = real ? (p["response_id"] as string) : `\0line-${stats.linesRead}`;
      if (u === null) {
        stats.malformed++;
        return;
      }
      sawRecords = true;
      if (real && opts.seenResponses?.has(id)) return;
      records.set(id, { usage: u, model: typeof p["model"] === "string" ? p["model"] : model, at });
      return;
    }
    if (type === "event_msg") {
      if (p["type"] === "token_count") {
        if (tokenCount !== null) counts.push({ usage: tokenCount, model, at });
      } else skip(`event_msg:${typeof p["type"] === "string" ? p["type"].slice(0, 40) : "?"}`);
      return;
    }
    if (type === "response_item") {
      const itemType = typeof p["type"] === "string" ? p["type"] : "?";
      if (itemType in TOOL_TYPES) {
        const fixed = TOOL_TYPES[itemType];
        const raw = fixed ?? (typeof p["name"] === "string" ? p["name"] : null);
        const name = raw !== null && TOOL_NAME.test(raw) ? raw : "unknown";
        const id = typeof p["call_id"] === "string" ? p["call_id"] : typeof p["id"] === "string" ? p["id"] : `line-${stats.linesRead}`;
        if (!tools.has(id)) tools.set(id, { name, at });
      } else skip(`response_item:${itemType.slice(0, 40)}`);
      return;
    }
    skip(type.slice(0, 40));
  };

  if (offset > 0) {
    for await (const ev of readLines(file, { end: offset })) {
      if (ev.kind === "oversize") stats.oversize++;
      else handle(ev.text, false);
    }
  }
  for await (const ev of readLines(file, { start: offset })) {
    if (ev.kind === "oversize") stats.oversize++;
    else handle(ev.text, true);
  }
  if (opts.repoRoot !== null && (cwd === null || !isInside(opts.repoRoot, cwd))) return null;
  for (const id of records.keys()) if (!id.startsWith("\0")) opts.seenResponses?.add(id);
  if (stats.malformed * 2 > stats.linesRead) stats.failed = true;

  // Per-response records when the rollout has them; token_count events otherwise (never both).
  const responses = sawRecords ? [...records.values()] : counts;
  if (responses.length === 0 && tools.size === 0) return null;
  let input = 0, cached = 0, cacheWrite = 0, output = 0;
  const outByModel = new Map<string, number>();
  for (const r of responses) {
    input += Math.max(0, r.usage.input - r.usage.cached - r.usage.cacheWrite);
    cached += r.usage.cached;
    cacheWrite += r.usage.cacheWrite;
    output += r.usage.output;
    if (r.model !== null) outByModel.set(r.model, (outByModel.get(r.model) ?? 0) + r.usage.output);
  }
  let dominant: string | null = null;
  let best = -1;
  for (const [m, o] of [...outByModel].sort(([a], [b]) => (a < b ? -1 : 1))) if (o > best) [best, dominant] = [o, m];
  const byName = new Map<string, ToolCallStat>();
  for (const t of tools.values()) {
    const s = byName.get(t.name) ?? { name: t.name, count: 0, errors: 0, totalMs: null };
    s.count++;
    byName.set(t.name, s);
  }
  const failed = stats.failed;
  return {
    source: "codex",
    agentSessionId: sessionId,
    model: failed ? null : (dominant ?? model),
    inputTokens: failed ? null : input,
    outputTokens: failed ? null : output,
    cacheReadTokens: failed ? null : cached,
    cacheWriteTokens: failed ? null : cacheWrite,
    costUsd: null,
    costSource: null,
    toolCalls: failed ? [] : [...byName.values()].sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : 1)),
    startedAt: Number.isFinite(first) ? new Date(first).toISOString() : null,
    endedAt: Number.isFinite(last) ? new Date(last).toISOString() : null,
    activeMs: null,
    parseStats: stats,
  };
}

/** Merges several rollouts of one run into one usage row per agent session. */
export function mergeUsage(rows: readonly AgentUsage[]): AgentUsage[] {
  const by = new Map<string, AgentUsage>();
  for (const r of rows) {
    const key = r.agentSessionId ?? "";
    const prev = by.get(key);
    if (!prev) {
      by.set(key, { ...r, toolCalls: r.toolCalls.map((t) => ({ ...t })), parseStats: r.parseStats ? { ...r.parseStats, skippedByType: { ...r.parseStats.skippedByType } } : null });
      continue;
    }
    const add = (a: number | null, b: number | null) => (a === null || b === null ? null : a + b);
    prev.inputTokens = add(prev.inputTokens, r.inputTokens);
    prev.outputTokens = add(prev.outputTokens, r.outputTokens);
    prev.cacheReadTokens = add(prev.cacheReadTokens, r.cacheReadTokens);
    prev.cacheWriteTokens = add(prev.cacheWriteTokens, r.cacheWriteTokens);
    prev.costUsd = prev.costSource !== null && r.costSource !== null ? add(prev.costUsd, r.costUsd) : null;
    if (prev.costUsd === null) prev.costSource = null;
    for (const t of r.toolCalls) {
      const s = prev.toolCalls.find((x) => x.name === t.name);
      if (s) {
        s.count += t.count;
        s.errors += t.errors;
        s.totalMs = s.totalMs === null && t.totalMs === null ? null : (s.totalMs ?? 0) + (t.totalMs ?? 0);
      } else prev.toolCalls.push({ ...t });
    }
    prev.toolCalls.sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : 1));
    prev.startedAt = [prev.startedAt, r.startedAt].filter((x): x is string => x !== null).sort()[0] ?? null;
    prev.endedAt = [prev.endedAt, r.endedAt].filter((x): x is string => x !== null).sort().at(-1) ?? null;
    if (prev.parseStats && r.parseStats) {
      const a = prev.parseStats;
      const b = r.parseStats;
      a.files += b.files;
      a.linesRead += b.linesRead;
      a.malformed += b.malformed;
      a.oversize += b.oversize;
      a.outOfWindow += b.outOfWindow;
      for (const [k, v] of Object.entries(b.skippedByType)) a.skippedByType[k] = (a.skippedByType[k] ?? 0) + v;
      a.failed = a.failed || b.failed;
    }
    if (prev.model === null) prev.model = r.model;
  }
  return [...by.values()];
}
