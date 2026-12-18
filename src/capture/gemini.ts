/**
 * Gemini CLI chat reader (docs/designs/capture.md §7.2).
 *
 * Checked against google-gemini/gemini-cli at d2cc59a (December 2026;
 * `packages/core/src/services/chatRecordingService.ts`,
 * `chatRecordingTypes.ts`, `config/storage.ts`, `config/projectRegistry.ts`):
 *
 * - Chats live under `<home>/.gemini/tmp/<project>/chats/` (`home` is
 *   `GEMINI_CLI_HOME`, else the user's home): `session-*.jsonl`, subagent
 *   chats in `chats/<parent id>/*.jsonl`, and legacy whole-file `.json`. The
 *   project directory is a short slug whose `.project_root` file holds the
 *   project path, or (before the slugs) the SHA-256 of that path.
 * - A JSONL file is replayed: a record with `sessionId` and `projectHash` is
 *   metadata; a record with `id` (and no `$patch`) is a message, replacing an
 *   earlier one with the same id in place; `$set` updates metadata, and a
 *   `$set.messages` list replaces all messages; `$rewindTo: id` drops that
 *   message and every later one (all of them when the id is unknown);
 *   `$patch` may remove ids (`removeIds`) and reorder (`orderIds`); its
 *   content and tool-result updates carry no usage and are ignored.
 * - `type: "gemini"` messages carry `model`, `tokens { input, output, cached,
 *   thoughts, tool, total }` (`input` is the prompt count including
 *   `cached`; `thoughts` are billed as output; `tool` is the tool-use prompt)
 *   and `toolCalls[] { id, name, status }`.
 *
 * Usage of a run is the messages that are new, or whose usage changed, in
 * the replay after the run compared with the replay before it. Only ids,
 * timestamps, models, token counts and tool names and statuses are kept:
 * never content, thoughts, arguments or results.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isInside } from "./codex";
import { readLines } from "./lines";
import { emptyParseStats, type AgentUsage, type ParseStats, type ToolCallStat } from "./usage";

/** Legacy whole-file chats larger than this are skipped (reported as oversize). */
export const MAX_JSON_CHAT_BYTES = 64 * 1024 * 1024;

export interface GeminiMessage {
  id: string;
  at: number;
  model: string | null;
  input: number;
  cached: number;
  output: number;
  thoughts: number;
  tool: number;
  tools: Array<{ id: string; name: string; status: string }>;
}

export interface GeminiChat {
  sessionId: string | null;
  /** Gemini messages after replay, in order. */
  messages: Map<string, GeminiMessage>;
  stats: ParseStats;
}

export function geminiTmpDir(env: NodeJS.ProcessEnv = process.env): string {
  const home = env["GEMINI_CLI_HOME"];
  return path.join(home && path.isAbsolute(home) ? home : os.homedir(), ".gemini", "tmp");
}

/** Chat files of the projects inside `repoRoot`, with their sizes. */
export function listGeminiChats(repoRoot: string, env: NodeJS.ProcessEnv = process.env): Map<string, number> {
  const out = new Map<string, number>();
  const tmp = geminiTmpDir(env);
  const hashes = new Set<string>();
  for (const p of new Set([repoRoot, path.resolve(repoRoot), (() => { try { return fs.realpathSync.native(repoRoot); } catch { return repoRoot; } })()])) {
    hashes.add(crypto.createHash("sha256").update(p).digest("hex"));
  }
  let dirs: fs.Dirent[];
  try {
    dirs = fs.readdirSync(tmp, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const dir = path.join(tmp, d.name);
    let ours = hashes.has(d.name);
    if (!ours) {
      try {
        const owner = fs.readFileSync(path.join(dir, ".project_root"), "utf8").trim();
        ours = owner !== "" && path.isAbsolute(owner) && isInside(repoRoot, owner);
      } catch {
        /* no marker */
      }
    }
    if (!ours) continue;
    const walk = (p: string, depth: number) => {
      if (depth > 3) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(p, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const f = path.join(p, e.name);
        if (e.isDirectory()) walk(f, depth + 1);
        else if (e.isFile() && (e.name.endsWith(".jsonl") || (e.name.endsWith(".json") && e.name.startsWith("session-")))) {
          try {
            out.set(f, fs.statSync(f).size);
          } catch {
            /* removed meanwhile */
          }
        }
      }
    };
    walk(path.join(dir, "chats"), 0);
  }
  return out;
}

const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const TOOL_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$/;

function n(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** The structural part of a message record; null for anything that is not a Gemini reply. */
function toMessage(r: Record<string, unknown>): GeminiMessage | null {
  if (r["type"] !== "gemini" || typeof r["id"] !== "string") return null;
  const t = isObj(r["tokens"]) ? r["tokens"] : {};
  const at = typeof r["timestamp"] === "string" ? Date.parse(r["timestamp"]) : NaN;
  const tools: GeminiMessage["tools"] = [];
  if (Array.isArray(r["toolCalls"])) {
    for (const c of r["toolCalls"]) {
      if (!isObj(c)) continue;
      const name = typeof c["name"] === "string" && TOOL_NAME.test(c["name"]) ? c["name"] : "unknown";
      tools.push({ id: typeof c["id"] === "string" ? c["id"].slice(0, 128) : "", name, status: typeof c["status"] === "string" ? c["status"].slice(0, 32) : "" });
    }
  }
  return {
    id: r["id"].slice(0, 256),
    at: Number.isNaN(at) ? 0 : at,
    model: typeof r["model"] === "string" && /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/.test(r["model"]) ? r["model"] : null,
    input: n(t["input"]),
    cached: n(t["cached"]),
    output: n(t["output"]),
    thoughts: n(t["thoughts"]),
    tool: n(t["tool"]),
    tools,
  };
}

/** Replays chat records in the order Gemini CLI does (its loader's rules, usage fields only). */
export class GeminiReplay {
  /** Every message id in order (user ones too, for rewinds and ordering); value null for non-Gemini messages. */
  private order = new Map<string, GeminiMessage | null>();
  sessionId: string | null = null;
  stats: ParseStats = { ...emptyParseStats(), files: 1 };

  private setAll(list: unknown[]): void {
    this.order.clear();
    for (const m of list) if (isObj(m) && typeof m["id"] === "string" && !("$patch" in m)) this.order.set(m["id"], toMessage(m));
  }

  record(r: unknown): void {
    if (!isObj(r)) {
      this.stats.malformed++;
      return;
    }
    if (typeof r["$rewindTo"] === "string") {
      const target = r["$rewindTo"];
      if (!this.order.has(target)) {
        this.order.clear();
        return;
      }
      let found = false;
      for (const id of [...this.order.keys()]) {
        if (id === target) found = true;
        if (found) this.order.delete(id);
      }
      return;
    }
    if (isObj(r["$patch"])) {
      const p = r["$patch"];
      if (Array.isArray(p["removeIds"])) for (const id of p["removeIds"]) if (typeof id === "string") this.order.delete(id);
      if (Array.isArray(p["orderIds"])) {
        const ordered: Array<[string, GeminiMessage | null]> = [];
        const set = new Set<string>();
        for (const id of p["orderIds"]) {
          if (typeof id === "string" && this.order.has(id) && !set.has(id)) {
            set.add(id);
            ordered.push([id, this.order.get(id)!]);
          }
        }
        const prefix = [...this.order].filter(([id]) => !set.has(id));
        this.order = new Map([...prefix, ...ordered]);
      }
      return;
    }
    if (typeof r["id"] === "string" && !("$patch" in r)) {
      this.order.set(r["id"], toMessage(r));
      return;
    }
    if (isObj(r["$set"])) {
      const s = r["$set"];
      if (Array.isArray(s["messages"])) this.setAll(s["messages"]);
      if (typeof s["sessionId"] === "string" && ID.test(s["sessionId"])) this.sessionId = s["sessionId"];
      return;
    }
    if (typeof r["sessionId"] === "string" && typeof r["projectHash"] === "string") {
      if (ID.test(r["sessionId"])) this.sessionId = r["sessionId"];
      if (Array.isArray(r["messages"])) for (const m of r["messages"]) if (isObj(m) && typeof m["id"] === "string") this.order.set(m["id"], toMessage(m));
      return;
    }
    this.stats.malformed++;
  }

  line(text: string): void {
    this.stats.linesRead++;
    let r: unknown;
    try {
      r = JSON.parse(text);
    } catch {
      this.stats.malformed++;
      return;
    }
    this.record(r);
  }

  chat(): GeminiChat {
    const messages = new Map<string, GeminiMessage>();
    for (const [id, m] of this.order) if (m !== null) messages.set(id, m);
    const stats = { ...this.stats, failed: this.stats.malformed * 2 > this.stats.linesRead };
    return { sessionId: this.sessionId, messages, stats };
  }
}

/** Replays a chat file, optionally only its first `endOffset` bytes (the file as it was before a run). */
export async function replayGeminiFile(file: string, endOffset?: number): Promise<GeminiChat> {
  const replay = new GeminiReplay();
  if (file.endsWith(".json")) {
    const size = fs.statSync(file).size;
    if (size > MAX_JSON_CHAT_BYTES) {
      replay.stats.oversize++;
      return replay.chat();
    }
    replay.stats.linesRead = 1;
    let doc: unknown;
    try {
      doc = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      replay.stats.malformed++;
      return replay.chat();
    }
    replay.record(doc);
    return replay.chat();
  }
  for await (const ev of readLines(file, { end: endOffset })) {
    if (ev.kind === "oversize") replay.stats.oversize++;
    else replay.line(ev.text);
  }
  return replay.chat();
}

function key(m: GeminiMessage): string {
  return JSON.stringify([m.model, m.input, m.cached, m.output, m.thoughts, m.tool, m.tools.map((t) => [t.id, t.status])]);
}

/** A fingerprint per message of a chat as it was before a run. */
export function fingerprints(chat: GeminiChat): Map<string, string> {
  return new Map([...chat.messages].map(([id, m]) => [id, key(m)]));
}

/**
 * Usage of the messages of `after` that are not in `before` (or changed),
 * and that fall inside `window` when one is given (backfill).
 */
export function geminiUsage(after: GeminiChat, before: Map<string, string> | null, window?: { startMs: number; endMs: number }): AgentUsage | null {
  const counted: GeminiMessage[] = [];
  const stats = { ...after.stats, skippedByType: { ...after.stats.skippedByType } };
  for (const [id, m] of after.messages) {
    if (before !== null && before.get(id) === key(m)) continue;
    if (window && (m.at < window.startMs || m.at > window.endMs)) {
      stats.outOfWindow++;
      continue;
    }
    counted.push(m);
  }
  if (counted.length === 0) return null;
  let input = 0, cached = 0, output = 0;
  const outByModel = new Map<string, number>();
  const tools = new Map<string, ToolCallStat>();
  for (const m of counted) {
    input += Math.max(0, m.input - m.cached) + m.tool;
    cached += m.cached;
    output += m.output + m.thoughts;
    if (m.model !== null) outByModel.set(m.model, (outByModel.get(m.model) ?? 0) + m.output + m.thoughts);
    for (const t of m.tools) {
      const s = tools.get(t.name) ?? { name: t.name, count: 0, errors: 0, totalMs: null };
      s.count++;
      if (t.status === "error") s.errors++;
      tools.set(t.name, s);
    }
  }
  let model: string | null = null;
  let best = -1;
  for (const [m, o] of [...outByModel].sort(([a], [b]) => (a < b ? -1 : 1))) if (o > best) [best, model] = [o, m];
  let first = Infinity;
  let last = -Infinity;
  for (const m of counted) {
    if (m.at <= 0) continue;
    first = Math.min(first, m.at);
    last = Math.max(last, m.at);
  }
  const failed = stats.failed;
  return {
    source: "gemini",
    agentSessionId: after.sessionId,
    model: failed ? null : model,
    inputTokens: failed ? null : input,
    outputTokens: failed ? null : output,
    cacheReadTokens: failed ? null : cached,
    cacheWriteTokens: null,
    costUsd: null,
    costSource: null,
    toolCalls: failed ? [] : [...tools.values()].sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : 1)),
    startedAt: Number.isFinite(first) ? new Date(first).toISOString() : null,
    endedAt: Number.isFinite(last) ? new Date(last).toISOString() : null,
    activeMs: null,
    parseStats: stats,
  };
}
