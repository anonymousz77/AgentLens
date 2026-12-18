/**
 * Claude Code transcript reader (docs/designs/capture.md §6).
 *
 * A transcript is JSONL at `<projects>/<cwd-slug>/<session_id>.jsonl`, with
 * subagent transcripts at `<projects>/<cwd-slug>/<session_id>/subagents/*.jsonl`.
 * The fields read here were checked against transcripts written by Claude
 * Code 2.1.312 to 2.1.351 (December 2026):
 *
 * - `type: "assistant"` lines carry `timestamp`, `requestId` and `message`
 *   with `id`, `model` and `usage` (`input_tokens`, `output_tokens`,
 *   `cache_read_input_tokens`, `cache_creation_input_tokens`, and
 *   `cache_creation.ephemeral_5m_input_tokens` / `ephemeral_1h_input_tokens`,
 *   plus `speed`, `service_tier` and `inference_geo`). One API response is
 *   split over several lines, one content block each, that repeat
 *   `message.id` and `usage`: usage is de-duplicated by `message.id`, taking
 *   the maximum of each field over the copies. `model: "<synthetic>"` marks a
 *   message Claude Code wrote itself (no API call); it is skipped.
 * - `type: "user"` lines carry `tool_result` blocks (`tool_use_id`,
 *   `is_error`) matching the assistant's `tool_use` blocks (`id`, `name`).
 * - `type: "system"` lines with `subtype: "turn_duration"` carry `durationMs`,
 *   summed as active time.
 *
 * Reported cost: assistant lines carry no cost field. A `type: "cost-state"`
 * line holds Claude Code's running total for the whole agent session
 * (`totalCostUSD`) but has no timestamp, so it cannot be limited to a Skry
 * session's window (a turn, or a resumed session) and is not used; Claude
 * Code's own cost comes from OTLP (§7.1).
 *
 * Only structure is read: content blocks are touched for `type`, `id`,
 * `name`, `tool_use_id` and `is_error`, never for text, thinking, tool input
 * or tool output.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readLines } from "./lines";
import { priceRequest } from "./pricing";
import { emptyParseStats, type AgentUsage, type ParseStats, type ToolCallStat } from "./usage";

/** Directories a transcript may live under: `$CLAUDE_CONFIG_DIR/projects` and `~/.claude/projects`. */
export function claudeProjectsRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const roots: string[] = [];
  const configDir = env["CLAUDE_CONFIG_DIR"];
  if (configDir) roots.push(path.join(configDir, "projects"));
  roots.push(path.join(os.homedir(), ".claude", "projects"));
  const real: string[] = [];
  for (const r of roots) {
    try {
      real.push(fs.realpathSync.native(r));
    } catch {
      /* not there */
    }
  }
  return [...new Set(real)];
}

function inside(child: string, root: string): boolean {
  const norm = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
  const rel = path.relative(norm(root), norm(child));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export type TranscriptFiles = { files: string[] } | { rejected: "missing" | "outside-projects" };

/**
 * The transcript and its subagent transcripts, each by real path and only if
 * it resolves inside a Claude projects directory (threat C2): a forged
 * `transcript_path` can never make Skry read another file.
 */
export function resolveTranscriptFiles(transcriptPath: string, agentSessionId: string, env: NodeJS.ProcessEnv = process.env): TranscriptFiles {
  let main: string;
  try {
    main = fs.realpathSync.native(transcriptPath);
  } catch {
    return { rejected: "missing" };
  }
  const roots = claudeProjectsRoots(env);
  const contained = (p: string) => roots.some((root) => inside(p, root));
  if (!contained(main)) return { rejected: "outside-projects" };
  try {
    if (!fs.statSync(main).isFile()) return { rejected: "outside-projects" };
  } catch {
    return { rejected: "missing" };
  }
  const files = [main];
  const subDir = path.join(path.dirname(main), agentSessionId, "subagents");
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(subDir).filter((n) => n.endsWith(".jsonl")).sort();
  } catch {
    /* no subagents */
  }
  for (const name of entries) {
    try {
      const real = fs.realpathSync.native(path.join(subDir, name));
      if (contained(real) && fs.statSync(real).isFile()) files.push(real);
    } catch {
      /* vanished */
    }
  }
  return { files };
}

export interface UsageWindow {
  /** Inclusive bounds in epoch milliseconds. */
  startMs: number;
  endMs: number;
}

interface Response {
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  /** Whether any copy carried the 5m/1h split of its cache writes. */
  split: boolean;
  speed: string | null;
  tier: string | null;
  geo: string | null;
  requestId: string | null;
}

/** Most distinct line types tracked by name; the rest are counted as "other". */
const MAX_TYPE_KEYS = 64;

function count(n: unknown): number {
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function shortStr(v: unknown, max = 128): string | null {
  return typeof v === "string" && v.length > 0 && v.length <= max ? v : null;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Accumulates one transcript's lines; exported for the property tests. */
export class TranscriptAccumulator {
  readonly stats: ParseStats = emptyParseStats();
  private readonly responses = new Map<string, Response>();
  private readonly toolUses = new Map<string, { name: string; at: number }>();
  private readonly toolResults = new Map<string, { at: number; error: boolean }>();
  private activeMs = 0;
  private sawTurnDuration = false;
  private first = Number.POSITIVE_INFINITY;
  private last = Number.NEGATIVE_INFINITY;

  constructor(private readonly window: UsageWindow) {}

  private skip(type: string): void {
    const keys = this.stats.skippedByType;
    const key = Object.hasOwn(keys, type) || Object.keys(keys).length < MAX_TYPE_KEYS ? type : "other";
    keys[key] = (keys[key] ?? 0) + 1;
  }

  oversize(): void {
    this.stats.linesRead++;
    this.stats.oversize++;
  }

  line(text: string): void {
    this.stats.linesRead++;
    let o: unknown;
    try {
      o = JSON.parse(text);
    } catch {
      this.stats.malformed++;
      return;
    }
    if (!isObject(o) || typeof o["type"] !== "string") {
      this.stats.malformed++;
      return;
    }
    const type = o["type"];
    if (type !== "assistant" && type !== "user" && type !== "system") {
      this.skip(type.length <= 64 ? type : "other");
      return;
    }
    const at = typeof o["timestamp"] === "string" ? Date.parse(o["timestamp"]) : Number.NaN;
    if (Number.isNaN(at)) {
      this.stats.malformed++;
      return;
    }
    const inWindow = at >= this.window.startMs && at <= this.window.endMs;
    if (type === "user") {
      this.user(o, at, inWindow);
      return;
    }
    if (!inWindow) {
      this.stats.outOfWindow++;
      return;
    }
    if (type === "system") {
      if (o["subtype"] === "turn_duration" && typeof o["durationMs"] === "number" && Number.isFinite(o["durationMs"]) && o["durationMs"] >= 0) {
        this.activeMs += o["durationMs"];
        this.sawTurnDuration = true;
        this.seen(at);
      } else {
        this.skip("system");
      }
      return;
    }
    this.assistant(o, at);
  }

  private seen(at: number): void {
    if (at < this.first) this.first = at;
    if (at > this.last) this.last = at;
  }

  private user(o: Record<string, unknown>, at: number, inWindow: boolean): void {
    const message = o["message"];
    if (!isObject(message)) {
      this.stats.malformed++;
      return;
    }
    if (inWindow) this.seen(at);
    else this.stats.outOfWindow++;
    const content = message["content"];
    // A string is a prompt typed by the user: never read.
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (!isObject(block) || block["type"] !== "tool_result") continue;
      const id = shortStr(block["tool_use_id"]);
      // A result is kept whatever its time: its call may be in the window.
      if (id !== null && !this.toolResults.has(id)) this.toolResults.set(id, { at, error: block["is_error"] === true });
    }
  }

  private assistant(o: Record<string, unknown>, at: number): void {
    const message = o["message"];
    if (!isObject(message) || typeof message["id"] !== "string" || !isObject(message["usage"])) {
      this.stats.malformed++;
      return;
    }
    const model = shortStr(message["model"]);
    if (model === null) {
      this.stats.malformed++;
      return;
    }
    if (model === "<synthetic>") {
      this.skip("synthetic");
      return;
    }
    this.seen(at);
    const u = message["usage"];
    const cc = isObject(u["cache_creation"]) ? u["cache_creation"] : null;
    const next: Response = {
      model,
      input: count(u["input_tokens"]),
      output: count(u["output_tokens"]),
      cacheRead: count(u["cache_read_input_tokens"]),
      cacheWrite: count(u["cache_creation_input_tokens"]),
      cacheWrite5m: cc ? count(cc["ephemeral_5m_input_tokens"]) : 0,
      cacheWrite1h: cc ? count(cc["ephemeral_1h_input_tokens"]) : 0,
      split: cc !== null,
      speed: shortStr(u["speed"], 32),
      tier: shortStr(u["service_tier"], 32),
      geo: shortStr(u["inference_geo"], 32),
      requestId: shortStr(o["requestId"], 256),
    };
    const id = message["id"];
    const prev = this.responses.get(id);
    if (prev === undefined) {
      this.responses.set(id, next);
    } else {
      // Copies of one response: the maximum per field also absorbs a copy
      // written before streaming finished, or a truncated last line.
      prev.input = Math.max(prev.input, next.input);
      prev.output = Math.max(prev.output, next.output);
      prev.cacheRead = Math.max(prev.cacheRead, next.cacheRead);
      prev.cacheWrite = Math.max(prev.cacheWrite, next.cacheWrite);
      prev.cacheWrite5m = Math.max(prev.cacheWrite5m, next.cacheWrite5m);
      prev.cacheWrite1h = Math.max(prev.cacheWrite1h, next.cacheWrite1h);
      prev.split ||= next.split;
      prev.speed ??= next.speed;
      prev.tier ??= next.tier;
      prev.geo ??= next.geo;
      prev.requestId ??= next.requestId;
    }
    const content = message["content"];
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (!isObject(block) || block["type"] !== "tool_use") continue;
      const toolId = shortStr(block["id"]);
      const name = shortStr(block["name"]);
      if (toolId !== null && name !== null && !this.toolUses.has(toolId)) this.toolUses.set(toolId, { name, at });
    }
  }

  result(agentSessionId: string | null): AgentUsage {
    this.stats.failed = this.stats.linesRead > 0 && this.stats.malformed * 2 > this.stats.linesRead;
    const base = {
      source: "claude-code-transcript" as const,
      agentSessionId,
      startedAt: Number.isFinite(this.first) ? new Date(this.first).toISOString() : null,
      endedAt: Number.isFinite(this.last) ? new Date(this.last).toISOString() : null,
      parseStats: this.stats,
    };
    if (this.stats.failed) {
      // A format this reader no longer understands: no partial numbers.
      return {
        ...base,
        model: null,
        inputTokens: null,
        outputTokens: null,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        costUsd: null,
        costSource: null,
        toolCalls: [],
        activeMs: null,
      };
    }
    let input = 0;
    let output = 0;
    let cacheRead = 0;
    let cacheWrite = 0;
    let cost: number | null = 0;
    const outputByModel = new Map<string, number>();
    const responsesByModel: Record<string, number> = {};
    const requestIds = new Set<string>();
    for (const r of this.responses.values()) {
      input += r.input;
      output += r.output;
      cacheRead += r.cacheRead;
      cacheWrite += r.cacheWrite;
      outputByModel.set(r.model, (outputByModel.get(r.model) ?? 0) + r.output);
      responsesByModel[r.model] = (responsesByModel[r.model] ?? 0) + 1;
      if (r.requestId !== null) requestIds.add(r.requestId);
      if (cost !== null) {
        // Without the split (older transcripts) every write went to the
        // 5-minute cache, the only one that existed before the split appeared.
        const w1h = r.split ? Math.min(r.cacheWrite1h, r.cacheWrite) : 0;
        const w5m = r.split ? r.cacheWrite - w1h : r.cacheWrite;
        const c = priceRequest({
          model: r.model,
          inputTokens: r.input,
          outputTokens: r.output,
          cacheReadTokens: r.cacheRead,
          cacheWrite5mTokens: w5m,
          cacheWrite1hTokens: w1h,
          speed: r.speed,
          serviceTier: r.tier,
          inferenceGeo: r.geo,
        });
        cost = c === null ? null : cost + c;
      }
    }
    let model: string | null = null;
    let best = -1;
    for (const [m, out] of [...outputByModel].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      if (out > best) {
        best = out;
        model = m;
      }
    }
    const tools = new Map<string, ToolCallStat>();
    for (const [id, use] of this.toolUses) {
      const stat = tools.get(use.name) ?? { name: use.name, count: 0, errors: 0, totalMs: null };
      stat.count++;
      const res = this.toolResults.get(id);
      if (res !== undefined) {
        if (res.error) stat.errors++;
        if (res.at >= use.at) stat.totalMs = (stat.totalMs ?? 0) + (res.at - use.at);
      }
      tools.set(use.name, stat);
    }
    return {
      ...base,
      model,
      inputTokens: input,
      outputTokens: output,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      costUsd: cost,
      costSource: cost === null ? null : "priced",
      toolCalls: [...tools.values()].sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
      activeMs: this.sawTurnDuration ? this.activeMs : null,
      requestIds: [...requestIds].sort(),
      responsesByModel,
    };
  }
}

/** Reads a transcript and its subagent transcripts into one usage record for the window. */
export async function readClaudeTranscript(files: readonly string[], window: UsageWindow, agentSessionId: string | null): Promise<AgentUsage> {
  const acc = new TranscriptAccumulator(window);
  for (const file of files) {
    acc.stats.files++;
    for await (const ev of readLines(file)) {
      if (ev.kind === "oversize") acc.oversize();
      else acc.line(ev.text);
    }
  }
  return acc.result(agentSessionId);
}
