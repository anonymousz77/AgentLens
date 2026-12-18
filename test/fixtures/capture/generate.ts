/**
 * Seeded fixture generator for the capture readers (docs/designs/capture.md
 * §14). Real transcripts are private, so fixtures are generated: each one is
 * written next to the `AgentUsage` the reader must produce from it, computed
 * here from the generated records rather than by the reader.
 *
 * Claude Code transcripts follow the shape Claude Code 2.1 writes (see
 * src/capture/claudeTranscript.ts): responses split over several lines that
 * repeat `message.id` and `usage`, subagent transcripts, line types the
 * reader does not use, `<synthetic>` messages, lines outside the session's
 * window, and a truncated last line. Every text field carries the canary
 * string, so tests can prove no text reaches the database or logs (C1).
 *
 * Usage: `npx tsx test/fixtures/capture/generate.ts <out-dir> [seed]` writes a
 * transcript tree under `<out-dir>/projects/` and `<out-dir>/expected.json`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { priceRequest } from "../../../src/capture/pricing";
import type { AgentUsage, ParseStats, ToolCallStat } from "../../../src/capture/usage";

export const CANARY = "SKRY-CANARY-7f3a9c";

/** Deterministic PRNG (mulberry32). */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const int = (r: () => number, min: number, max: number) => min + Math.floor(r() * (max - min + 1));
const pick = <T>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
const hex = (r: () => number, n: number) => Array.from({ length: n }, () => Math.floor(r() * 16).toString(16)).join("");

export const TOOL_NAMES = ["Read", "Edit", "Bash", "Grep", "Glob", "Write", "TodoWrite", "WebFetch"] as const;

export interface ToolCallSpec {
  id: string;
  name: string;
  /** Milliseconds after the response until its result; null: never answered. */
  resultAfterMs: number | null;
  error: boolean;
}

/** One API response as Claude Code records it, before it is split into lines. */
export interface ResponseSpec {
  messageId: string;
  requestId: string | null;
  model: string;
  at: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  /** Content blocks in order: "thinking", "text" or a tool call. */
  blocks: Array<"thinking" | "text" | ToolCallSpec>;
  sidechain: boolean;
}

export interface LineContext {
  sessionId: string;
  cwd: string;
  agentId?: string;
}

const iso = (ms: number) => new Date(ms).toISOString();

function usageOf(r: ResponseSpec, outputOverride?: number) {
  return {
    input_tokens: r.input,
    cache_creation_input_tokens: r.cacheWrite5m + r.cacheWrite1h,
    cache_read_input_tokens: r.cacheRead,
    cache_creation: { ephemeral_5m_input_tokens: r.cacheWrite5m, ephemeral_1h_input_tokens: r.cacheWrite1h },
    output_tokens: outputOverride ?? r.output,
    server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
    service_tier: "standard",
    inference_geo: "global",
    speed: "standard",
    iterations: [],
    output_tokens_details: { thinking_tokens: Math.floor(r.output / 3) },
  };
}

function blockJson(b: ResponseSpec["blocks"][number]): Record<string, unknown> {
  if (b === "thinking") return { type: "thinking", thinking: `${CANARY} thinking about the task`, signature: "c2lnbmF0dXJl" };
  if (b === "text") return { type: "text", text: `${CANARY} here is what I changed` };
  return { type: "tool_use", id: b.id, name: b.name, input: { command: `${CANARY} run something`, file_path: `/tmp/${CANARY}.ts` }, caller: { type: "direct" } };
}

/**
 * The transcript lines of one response: one line per content block, each
 * repeating `message.id` and `usage`. `streamedCopies` adds earlier copies
 * written mid-stream with a smaller `output_tokens`, as older Claude Code
 * versions did; the reader's per-field maximum must ignore them.
 */
export function responseLines(r: ResponseSpec, ctx: LineContext, streamedCopies = 0): string[] {
  const lines: string[] = [];
  const base = (block: Record<string, unknown>, output?: number) =>
    JSON.stringify({
      parentUuid: null,
      isSidechain: r.sidechain,
      ...(ctx.agentId ? { agentId: ctx.agentId } : {}),
      userType: "external",
      cwd: ctx.cwd,
      sessionId: ctx.sessionId,
      version: "2.1.351",
      gitBranch: "main",
      message: {
        id: r.messageId,
        type: "message",
        role: "assistant",
        model: r.model,
        content: [block],
        stop_reason: null,
        stop_sequence: null,
        usage: usageOf(r, output),
      },
      ...(r.requestId !== null ? { requestId: r.requestId } : {}),
      type: "assistant",
      uuid: `${r.messageId}-${lines.length}`,
      timestamp: iso(r.at),
    });
  for (let i = 0; i < streamedCopies; i++) lines.push(base(blockJson(r.blocks[0] ?? "text"), Math.floor((r.output * (i + 1)) / (streamedCopies + 2))));
  for (const b of r.blocks) lines.push(base(blockJson(b)));
  if (r.blocks.length === 0) lines.push(base({ type: "text", text: CANARY }));
  return lines;
}

export function toolResultLine(call: ToolCallSpec, at: number, ctx: LineContext, sidechain: boolean): string {
  return JSON.stringify({
    parentUuid: null,
    isSidechain: sidechain,
    ...(ctx.agentId ? { agentId: ctx.agentId } : {}),
    userType: "external",
    cwd: ctx.cwd,
    sessionId: ctx.sessionId,
    version: "2.1.351",
    type: "user",
    message: { role: "user", content: [{ tool_use_id: call.id, type: "tool_result", content: `${CANARY} tool output`, ...(call.error ? { is_error: true } : {}) }] },
    toolUseResult: { stdout: `${CANARY} stdout`, stderr: "" },
    uuid: `${call.id}-result`,
    timestamp: iso(at),
  });
}

function promptLine(at: number, ctx: LineContext): string {
  return JSON.stringify({ type: "user", message: { role: "user", content: `${CANARY} please fix the bug, my email is someone@example.com` }, sessionId: ctx.sessionId, cwd: ctx.cwd, uuid: `p-${at}`, timestamp: iso(at) });
}

function turnDurationLine(at: number, durationMs: number, ctx: LineContext): string {
  return JSON.stringify({ type: "system", subtype: "turn_duration", durationMs, messageCount: 4, isMeta: false, sessionId: ctx.sessionId, cwd: ctx.cwd, uuid: `t-${at}`, timestamp: iso(at) });
}

function otherSystemLine(at: number, ctx: LineContext): string {
  return JSON.stringify({ type: "system", subtype: "stop_hook_summary", content: CANARY, sessionId: ctx.sessionId, uuid: `s-${at}`, timestamp: iso(at) });
}

function syntheticLine(at: number, ctx: LineContext): string {
  return JSON.stringify({
    type: "assistant",
    isApiErrorMessage: true,
    sessionId: ctx.sessionId,
    message: { id: `synthetic-${at}`, model: "<synthetic>", role: "assistant", content: [{ type: "text", text: CANARY }], usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
    uuid: `syn-${at}`,
    timestamp: iso(at),
  });
}

/** Line types Claude Code writes that the reader does not use, plus one from a future version. */
function unknownTypeLine(r: () => number, ctx: LineContext): { type: string; line: string } {
  const type = pick(r, ["file-history-snapshot", "ai-title", "last-prompt", "cost-state", "queue-operation", "x-future-kind"]);
  const extra: Record<string, unknown> =
    type === "cost-state"
      ? { totalCostUSD: 12.5, modelUsage: { "claude-opus-5-5": { inputTokens: 1, outputTokens: 1, costUSD: 12.5 } } }
      : { content: `${CANARY} ${type}`, lastPrompt: CANARY, aiTitle: CANARY };
  return { type, line: JSON.stringify({ type, sessionId: ctx.sessionId, ...extra }) };
}

export interface TranscriptFixtureOptions {
  seed: number;
  /** Responses in the main transcript inside the window. */
  responses?: number;
  subagents?: number;
  /** A response in the window uses a model the pricing table lacks: cost must be null. */
  unknownModel?: boolean;
  /** Cut the last line in half, as a crash mid-write leaves it. */
  truncateLast?: boolean;
  /** Malformed lines to add (not JSON). */
  garbage?: number;
  /** Responses before the window and after it, from a resumed agent session. */
  outsideWindow?: number;
  /** Drop request ids from responses (older transcripts). */
  noRequestIds?: boolean;
  /** Earlier mid-stream copies per response. */
  streamedCopies?: number;
}

export interface TranscriptFixture {
  /** The `<projects>` root; set `CLAUDE_CONFIG_DIR` to its parent. */
  projectsDir: string;
  transcriptPath: string;
  sessionId: string;
  window: { startMs: number; endMs: number };
  expected: AgentUsage;
  /** The responses counted in the window, for generating matching OTLP events. */
  counted: ResponseSpec[];
  /** Tool calls of the counted responses that got a result, for OTLP `tool_result` events. */
  toolResults: Array<{ name: string; id: string; at: number; durationMs: number; error: boolean }>;
}

interface FileBuild {
  lines: string[];
  responses: ResponseSpec[];
}

/** Writes a transcript (and subagent transcripts) under `<root>/projects/` and returns what the reader must report. */
export function generateClaudeTranscript(root: string, opts: TranscriptFixtureOptions): TranscriptFixture {
  const r = rng(opts.seed);
  const sessionId = `${hex(r, 8)}-${hex(r, 4)}-${hex(r, 4)}-${hex(r, 4)}-${hex(r, 12)}`;
  const cwd = `/work/${CANARY}/repo`;
  const projectsDir = path.join(root, "projects");
  const slugDir = path.join(projectsDir, "-work-repo");
  fs.mkdirSync(slugDir, { recursive: true });
  const startMs = Date.parse("2026-12-18T09:00:00.000Z") + int(r, 0, 3600) * 1000;
  const endMs = startMs + 60 * 60 * 1000;
  const window = { startMs, endMs };

  const stats: ParseStats = { files: 0, linesRead: 0, malformed: 0, oversize: 0, outOfWindow: 0, skippedByType: {}, failed: false };
  const skip = (t: string) => (stats.skippedByType[t] = (stats.skippedByType[t] ?? 0) + 1);
  const counted: ResponseSpec[] = [];
  const seenTimes: number[] = [];
  let activeMs = 0;
  let sawTurn = false;
  const toolUses: Array<{ call: ToolCallSpec; at: number }> = [];
  const results = new Map<string, { at: number; error: boolean }>();
  let msgSeq = 0;

  const inWin = (t: number) => t >= startMs && t <= endMs;

  const makeResponse = (at: number, model: string, sidechain: boolean): ResponseSpec => {
    const blocks: ResponseSpec["blocks"] = [];
    if (r() < 0.7) blocks.push("thinking");
    if (r() < 0.6) blocks.push("text");
    const tools = int(r, 0, 3);
    for (let i = 0; i < tools; i++) {
      const unanswered = r() < 0.08;
      blocks.push({ id: `toolu_${hex(r, 20)}`, name: pick(r, TOOL_NAMES), resultAfterMs: unanswered ? null : int(r, 20, 9000), error: r() < 0.15 });
    }
    if (blocks.length === 0) blocks.push("text");
    msgSeq++;
    return {
      messageId: `msg_${hex(r, 24)}_${msgSeq}`,
      requestId: opts.noRequestIds ? null : `req_${hex(r, 24)}`,
      model,
      at,
      input: int(r, 1, 40),
      output: int(r, 20, 4000),
      cacheRead: int(r, 0, 200_000),
      cacheWrite5m: r() < 0.5 ? int(r, 0, 20_000) : 0,
      cacheWrite1h: r() < 0.5 ? int(r, 0, 20_000) : 0,
      blocks,
      sidechain,
    };
  };

  // Mirrors the reader's rules on the structured records, not on the lines.
  const emitResponse = (fb: FileBuild, resp: ResponseSpec, ctx: LineContext) => {
    const lines = responseLines(resp, ctx, opts.streamedCopies ?? 0);
    fb.lines.push(...lines);
    stats.linesRead += lines.length;
    if (!inWin(resp.at)) {
      stats.outOfWindow += lines.length;
    } else {
      counted.push(resp);
      seenTimes.push(resp.at);
      for (const b of resp.blocks) if (typeof b === "object") toolUses.push({ call: b, at: resp.at });
    }
    for (const b of resp.blocks) {
      if (typeof b !== "object" || b.resultAfterMs === null) continue;
      const at = resp.at + b.resultAfterMs;
      fb.lines.push(toolResultLine(b, at, ctx, resp.sidechain));
      stats.linesRead++;
      if (!results.has(b.id)) results.set(b.id, { at, error: b.error });
      if (inWin(at)) seenTimes.push(at);
      else stats.outOfWindow++;
    }
  };

  const buildFile = (ctx: LineContext, count: number, models: readonly string[], sidechain: boolean, extras: boolean): FileBuild => {
    const fb: FileBuild = { lines: [], responses: [] };
    let t = startMs + int(r, 1, 60) * 1000;
    const step = Math.floor((endMs - startMs - 120_000) / Math.max(1, count + 2));
    if (extras && (opts.outsideWindow ?? 0) > 0) {
      for (let i = 0; i < (opts.outsideWindow ?? 0); i++) emitResponse(fb, makeResponse(startMs - (i + 1) * 90_000, models[0]!, sidechain), ctx);
    }
    for (let i = 0; i < count; i++) {
      if (extras && i % 4 === 0) {
        fb.lines.push(promptLine(t - 500, ctx));
        stats.linesRead++;
        seenTimes.push(t - 500);
      }
      const model = opts.unknownModel && extras && i === Math.floor(count / 2) ? "claude-unlisted-9" : pick(r, models);
      emitResponse(fb, makeResponse(t, model, sidechain), ctx);
      if (extras && r() < 0.3) {
        const u = unknownTypeLine(r, ctx);
        fb.lines.push(u.line);
        stats.linesRead++;
        skip(u.type);
      }
      if (extras && r() < 0.1) {
        fb.lines.push(syntheticLine(t + 10, ctx));
        stats.linesRead++;
        skip("synthetic");
      }
      if (extras && i % 4 === 3) {
        const d = int(r, 1000, 120_000);
        fb.lines.push(turnDurationLine(t + 50, d, ctx));
        stats.linesRead++;
        activeMs += d;
        sawTurn = true;
        seenTimes.push(t + 50);
        fb.lines.push(otherSystemLine(t + 60, ctx));
        stats.linesRead++;
        skip("system");
      }
      t += int(r, Math.floor(step / 2), step);
    }
    if (extras && (opts.outsideWindow ?? 0) > 0) {
      for (let i = 0; i < (opts.outsideWindow ?? 0); i++) emitResponse(fb, makeResponse(endMs + (i + 1) * 90_000, models[0]!, sidechain), ctx);
    }
    if (extras) {
      for (let i = 0; i < (opts.garbage ?? 0); i++) {
        fb.lines.splice(int(r, 0, fb.lines.length), 0, `{not json ${CANARY}`);
        stats.linesRead++;
        stats.malformed++;
      }
    }
    return fb;
  };

  const mainCtx: LineContext = { sessionId, cwd };
  const main = buildFile(mainCtx, opts.responses ?? 24, ["claude-opus-5-5", "claude-opus-5-5", "claude-sonnet-5-5"], false, true);
  if (opts.truncateLast) {
    // A copy of the last assistant line, cut mid-write: one malformed line, no usage lost.
    const lastAssistant = [...main.lines].reverse().find((l) => l.includes('"type":"assistant"') && !l.includes("<synthetic>"));
    if (lastAssistant) {
      main.lines.push(lastAssistant.slice(0, Math.floor(lastAssistant.length / 2)));
      stats.linesRead++;
      stats.malformed++;
    }
  }
  const transcriptPath = path.join(slugDir, `${sessionId}.jsonl`);
  fs.writeFileSync(transcriptPath, main.lines.join("\n") + (opts.truncateLast ? "" : "\n"));
  stats.files++;

  const subDir = path.join(slugDir, sessionId, "subagents");
  for (let s = 0; s < (opts.subagents ?? 0); s++) {
    fs.mkdirSync(subDir, { recursive: true });
    const agentId = `a${hex(r, 16)}`;
    const fb = buildFile({ sessionId, cwd, agentId }, int(r, 3, 10), ["claude-haiku-5-5"], true, false);
    fs.writeFileSync(path.join(subDir, `agent-${agentId}.jsonl`), fb.lines.join("\n") + "\n");
    fs.writeFileSync(path.join(subDir, `agent-${agentId}.meta.json`), JSON.stringify({ agentType: CANARY }));
    stats.files++;
  }

  // Expected usage, from the records.
  let input = 0, output = 0, cacheRead = 0, cacheWrite = 0;
  let cost: number | null = 0;
  const outByModel = new Map<string, number>();
  const responsesByModel: Record<string, number> = {};
  for (const resp of counted) {
    input += resp.input;
    output += resp.output;
    cacheRead += resp.cacheRead;
    cacheWrite += resp.cacheWrite5m + resp.cacheWrite1h;
    outByModel.set(resp.model, (outByModel.get(resp.model) ?? 0) + resp.output);
    responsesByModel[resp.model] = (responsesByModel[resp.model] ?? 0) + 1;
    const c = priceRequest({ model: resp.model, inputTokens: resp.input, outputTokens: resp.output, cacheReadTokens: resp.cacheRead, cacheWrite5mTokens: resp.cacheWrite5m, cacheWrite1hTokens: resp.cacheWrite1h });
    cost = cost === null || c === null ? null : cost + c;
  }
  let model: string | null = null;
  let best = -1;
  for (const [m, o] of [...outByModel].sort(([a], [b]) => (a < b ? -1 : 1))) if (o > best) [best, model] = [o, m];
  const tools = new Map<string, ToolCallStat>();
  for (const { call, at } of toolUses) {
    const t = tools.get(call.name) ?? { name: call.name, count: 0, errors: 0, totalMs: null };
    t.count++;
    const res = results.get(call.id);
    if (res) {
      if (res.error) t.errors++;
      t.totalMs = (t.totalMs ?? 0) + (res.at - at);
    }
    tools.set(call.name, t);
  }
  const expected: AgentUsage = {
    source: "claude-code-transcript",
    agentSessionId: sessionId,
    model,
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    costUsd: cost,
    costSource: cost === null ? null : "priced",
    toolCalls: [...tools.values()].sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : 1)),
    startedAt: seenTimes.length ? iso(Math.min(...seenTimes)) : null,
    endedAt: seenTimes.length ? iso(Math.max(...seenTimes)) : null,
    activeMs: sawTurn ? activeMs : null,
    parseStats: stats,
    requestIds: [...new Set(counted.map((c) => c.requestId).filter((x): x is string => x !== null))].sort(),
    responsesByModel,
  };
  const toolResults = toolUses.flatMap(({ call, at }) => {
    const res = results.get(call.id);
    return res ? [{ name: call.name, id: call.id, at: res.at, durationMs: res.at - at, error: res.error }] : [];
  });
  return { projectsDir, transcriptPath, sessionId, window, expected, counted, toolResults };
}

/**
 * Writes a large single-file transcript of about `targetBytes` (the ingest
 * benchmark), returning the token totals the reader must report.
 */
export function writeLargeTranscript(file: string, targetBytes: number, seed: number): { bytes: number; lines: number; responses: number; outputTokens: number } {
  const r = rng(seed);
  const ctx: LineContext = { sessionId: "bench-session", cwd: "/work/bench" };
  const fd = fs.openSync(file, "w");
  let bytes = 0;
  let lines = 0;
  let responses = 0;
  let outputTokens = 0;
  let t = Date.parse("2026-12-18T09:00:00.000Z");
  const pad = "x".repeat(2000);
  try {
    while (bytes < targetBytes) {
      responses++;
      const resp: ResponseSpec = {
        messageId: `msg_bench_${responses}`,
        requestId: `req_bench_${responses}`,
        model: "claude-opus-5-5",
        at: t,
        input: int(r, 1, 40),
        output: int(r, 20, 4000),
        cacheRead: int(r, 0, 200_000),
        cacheWrite5m: int(r, 0, 5000),
        cacheWrite1h: int(r, 0, 5000),
        blocks: ["thinking", "text", { id: `toolu_bench_${responses}`, name: pick(r, TOOL_NAMES), resultAfterMs: int(r, 20, 3000), error: r() < 0.1 }],
        sidechain: false,
      };
      outputTokens += resp.output;
      const chunk: string[] = responseLines(resp, ctx);
      const call = resp.blocks[2] as ToolCallSpec;
      // Tool output is the bulk of a real transcript.
      chunk.push(toolResultLine(call, t + (call.resultAfterMs ?? 0), ctx, false).replace(`${CANARY} tool output`, `${CANARY} ${pad.slice(0, int(r, 200, 2000))}`));
      if (responses % 5 === 0) chunk.push(promptLine(t + 5000, ctx));
      const text = chunk.join("\n") + "\n";
      fs.writeSync(fd, text);
      bytes += Buffer.byteLength(text);
      lines += chunk.length;
      t += 7000;
    }
  } finally {
    fs.closeSync(fd);
  }
  return { bytes, lines, responses, outputTokens };
}

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const out = process.argv[2];
  if (!out) {
    console.error("usage: tsx test/fixtures/capture/generate.ts <out-dir> [seed]");
    process.exit(2);
  }
  const fx = generateClaudeTranscript(out, { seed: Number(process.argv[3] ?? 1), subagents: 2, truncateLast: true, outsideWindow: 2, garbage: 1 });
  fs.writeFileSync(path.join(out, "expected.json"), JSON.stringify({ transcriptPath: fx.transcriptPath, window: fx.window, expected: fx.expected }, null, 2) + "\n");
  console.log(`wrote ${fx.transcriptPath}`);
}
