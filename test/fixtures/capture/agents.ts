/**
 * Seeded fixture generators for the Codex, Gemini CLI and Aider readers
 * (docs/designs/capture.md §7.2, §14). Each generator returns the file's lines
 * and the totals the reader must produce, computed here from the generated
 * records, not by the reader. Every text field carries the canary string, so
 * tests can prove no text reaches the database.
 *
 * Shapes follow the agents' sources (see the reader modules for the commits
 * checked): Codex `{ timestamp, type, payload }` rollout lines, Gemini CLI's
 * replayed chat records, and the lines Aider appends to its chat history.
 */
import { CANARY, rng } from "./generate";

const int = (r: () => number, min: number, max: number) => min + Math.floor(r() * (max - min + 1));
const pick = <T>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
const hex = (r: () => number, n: number) => Array.from({ length: n }, () => Math.floor(r() * 16).toString(16)).join("");
const uuid = (r: () => number) => `${hex(r, 8)}-${hex(r, 4)}-${hex(r, 4)}-${hex(r, 4)}-${hex(r, 12)}`;
const iso = (ms: number) => new Date(ms).toISOString();

export interface ExpectedUsage {
  sessionId: string | null;
  model: string | null;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number | null;
  costUsd: number | null;
  tools: Record<string, { count: number; errors: number }>;
}

function addTool(e: ExpectedUsage, name: string, error = false): void {
  const t = (e.tools[name] ??= { count: 0, errors: 0 });
  t.count++;
  if (error) t.errors++;
}

function dominant(outByModel: Map<string, number>): string | null {
  let best = -1;
  let model: string | null = null;
  for (const [m, o] of [...outByModel].sort(([a], [b]) => (a < b ? -1 : 1))) if (o > best) [best, model] = [o, m];
  return model;
}

// ─── Codex ───────────────────────────────────────────────────────────────

export const CODEX_MODELS = ["gpt-5.5-codex", "gpt-5.5-codex-mini"] as const;
const CODEX_FUNCTIONS = ["shell", "update_plan", "view_image", "mcp__files__read"] as const;

export interface CodexOptions {
  seed: number;
  cwd: string;
  startMs: number;
  /** "records": `token_usage_record` lines (with `token_count` events too); "token_count": older rollouts. */
  variant: "records" | "token_count";
  turns?: number;
  /** Turns written before the run (a resumed rollout); their usage must not count. */
  turnsBefore?: number;
}

export interface CodexFixture {
  sessionId: string;
  lines: string[];
  /** Number of lines that existed before the run. */
  linesBefore: number;
  /** Usage of the lines after `linesBefore`. */
  expected: ExpectedUsage;
  /** Usage of the whole file. */
  expectedAll: ExpectedUsage;
  /** Time of the first and last counted line. */
  span: { startMs: number; endMs: number };
}

export function generateCodexRollout(o: CodexOptions): CodexFixture {
  const r = rng(o.seed);
  const turns = o.turns ?? 6;
  const before = o.turnsBefore ?? 0;
  const sessionId = uuid(r);
  const lines: string[] = [];
  const empty = (): ExpectedUsage => ({ sessionId, model: null, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: null, tools: {} });
  const expected = empty();
  const expectedAll = empty();
  const outAll = new Map<string, number>();
  const outAfter = new Map<string, number>();
  let t = o.startMs;
  let linesBefore = 0;
  let spanStart = Infinity;
  let spanEnd = -Infinity;
  const cum = { input_tokens: 0, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 0 };
  const push = (type: string, payload: unknown, counted: boolean) => {
    t += int(r, 200, 4000);
    lines.push(JSON.stringify({ timestamp: iso(t), type, payload }));
    if (counted) {
      spanStart = Math.min(spanStart, t);
      spanEnd = Math.max(spanEnd, t);
    }
  };
  push("session_meta", {
    session_id: sessionId,
    id: sessionId,
    timestamp: iso(o.startMs),
    cwd: o.cwd,
    originator: "codex_cli_rs",
    cli_version: "0.179.0",
    model_provider: "openai",
    base_instructions: { text: CANARY },
    git: { commit_hash: hex(r, 40), branch: "main" },
  }, false);
  for (let turn = 0; turn < turns; turn++) {
    const counted = turn >= before;
    if (turn === before) linesBefore = lines.length;
    const model = pick(r, CODEX_MODELS);
    const turnId = uuid(r);
    push("turn_context", { turn_id: turnId, cwd: o.cwd, model, effort: "medium", summary: "auto", approval_policy: "on-request" }, counted);
    push("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: CANARY }] }, counted);
    push("event_msg", { type: "user_message", message: CANARY }, counted);
    const responses = int(r, 1, 3);
    for (let k = 0; k < responses; k++) {
      push("response_item", { type: "reasoning", summary: [{ type: "summary_text", text: CANARY }], encrypted_content: CANARY }, counted);
      const calls = int(r, 0, 2);
      for (let c = 0; c < calls; c++) {
        const kind = int(r, 0, 3);
        const callId = `call_${hex(r, 24)}`;
        let name: string;
        if (kind === 0) {
          name = pick(r, CODEX_FUNCTIONS);
          push("response_item", { type: "function_call", name, arguments: JSON.stringify({ command: [CANARY] }), call_id: callId }, counted);
          push("response_item", { type: "function_call_output", call_id: callId, output: CANARY }, counted);
        } else if (kind === 1) {
          name = "apply_patch";
          push("response_item", { type: "custom_tool_call", status: "completed", call_id: callId, name, input: CANARY }, counted);
          push("response_item", { type: "custom_tool_call_output", call_id: callId, output: CANARY }, counted);
        } else if (kind === 2) {
          name = "local_shell";
          push("response_item", { type: "local_shell_call", call_id: callId, status: "completed", action: { type: "exec", command: ["echo", CANARY] } }, counted);
          push("response_item", { type: "function_call_output", call_id: callId, output: CANARY }, counted);
        } else {
          name = "web_search";
          push("response_item", { type: "web_search_call", status: "completed", action: { type: "search", query: CANARY } }, counted);
        }
        addTool(expectedAll, name);
        if (counted) addTool(expected, name);
      }
      push("response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text: CANARY }] }, counted);
      const cached = int(r, 0, 20000);
      const cacheWrite = int(r, 0, 4) === 0 ? int(r, 1, 3000) : 0;
      const fresh = int(r, 50, 6000);
      const output = int(r, 20, 3000);
      const usage = {
        input_tokens: fresh + cached + cacheWrite,
        cached_input_tokens: cached,
        cache_write_input_tokens: cacheWrite,
        output_tokens: output,
        reasoning_output_tokens: Math.floor(output / 3),
        total_tokens: fresh + cached + cacheWrite + output,
      };
      for (const k2 of Object.keys(cum) as Array<keyof typeof cum>) cum[k2] += usage[k2];
      for (const [e, out] of counted ? ([[expected, outAfter], [expectedAll, outAll]] as const) : ([[expectedAll, outAll]] as const)) {
        e.input += fresh;
        e.cacheRead += cached;
        e.cacheWrite! += cacheWrite;
        e.output += output;
        out.set(model, (out.get(model) ?? 0) + output);
      }
      if (o.variant === "records") {
        push("token_usage_record", { thread_id: sessionId, turn_id: turnId, session_id: sessionId, root_turn_id: turnId, response_id: `resp_${hex(r, 32)}`, model, usage, turn_token_usage: usage, thread_token_usage: { ...cum } }, counted);
      }
      const info = { total_token_usage: { ...cum }, last_token_usage: usage, model_context_window: 272000 };
      push("event_msg", { type: "token_count", info, rate_limits: { primary: { used_percent: r() * 100, window_minutes: 300 } } }, counted);
      // A rate-limit update repeats the same usage: never counted twice.
      if (int(r, 0, 2) === 0) push("event_msg", { type: "token_count", info, rate_limits: { primary: { used_percent: r() * 100, window_minutes: 300 } } }, counted);
    }
    push("event_msg", { type: "agent_message", message: CANARY }, counted);
    // Before the first response of a session, Codex may record a token_count with no info.
    if (turn === 0) push("event_msg", { type: "token_count", info: null, rate_limits: null }, counted);
  }
  if (before >= turns) linesBefore = lines.length;
  expected.model = dominant(outAfter);
  expectedAll.model = dominant(outAll);
  return { sessionId, lines, linesBefore, expected, expectedAll, span: { startMs: spanStart, endMs: spanEnd } };
}

// ─── Gemini CLI ──────────────────────────────────────────────────────────

export const GEMINI_MODELS = ["gemini-3-pro-preview", "gemini-3-flash-preview"] as const;
const GEMINI_TOOLS = ["read_file", "replace", "run_shell_command", "glob", "search_file_content", "write_file"] as const;

export interface GeminiOptions {
  seed: number;
  startMs: number;
  messages?: number;
  /** Records written before the run; usage of messages that are unchanged after it must not count. */
  splitAt?: number;
}

export interface GeminiFixture {
  sessionId: string;
  lines: string[];
  linesBefore: number;
  /** Usage of messages new or changed after `linesBefore`. */
  expected: ExpectedUsage;
  /** Usage of the whole replayed chat. */
  expectedAll: ExpectedUsage;
}

interface GemMsg {
  id: string;
  model: string;
  tokens: { input: number; output: number; cached: number; thoughts: number; tool: number; total: number };
  tools: Array<{ id: string; name: string; status: "success" | "error" | "cancelled" }>;
  rec: Record<string, unknown>;
}

function gemExpected(sessionId: string, msgs: Iterable<GemMsg>): ExpectedUsage {
  const e: ExpectedUsage = { sessionId, model: null, input: 0, output: 0, cacheRead: 0, cacheWrite: null, costUsd: null, tools: {} };
  const out = new Map<string, number>();
  for (const m of msgs) {
    e.input += m.tokens.input - m.tokens.cached + m.tokens.tool;
    e.cacheRead += m.tokens.cached;
    e.output += m.tokens.output + m.tokens.thoughts;
    out.set(m.model, (out.get(m.model) ?? 0) + m.tokens.output + m.tokens.thoughts);
    for (const t of m.tools) addTool(e, t.name, t.status === "error");
  }
  e.model = dominant(out);
  return e;
}

/**
 * A JSONL chat: metadata, user and Gemini messages, a streaming update that
 * rewrites a message by id, `$set` metadata updates, `$patch` content and
 * tool-result updates, and a `$rewindTo` that drops the last exchange.
 */
export function generateGeminiChat(o: GeminiOptions): GeminiFixture {
  const r = rng(o.seed);
  const n = o.messages ?? 8;
  const sessionId = uuid(r);
  const lines: string[] = [];
  let t = o.startMs;
  const at = () => iso((t += int(r, 300, 5000)));
  const live = new Map<string, GemMsg | null>();
  let snapshot: Map<string, string> | null = null;
  let linesBefore = 0;
  const fp = (m: GemMsg) => JSON.stringify([m.model, m.tokens, m.tools.map((x) => [x.id, x.status])]);
  const write = (rec: unknown) => lines.push(JSON.stringify(rec));
  write({ sessionId, projectHash: hex(r, 64), startTime: iso(o.startMs), lastUpdated: iso(o.startMs), kind: "main" });
  const gemini = (id: string): GemMsg => {
    const model = pick(r, GEMINI_MODELS);
    const input = int(r, 500, 30000);
    const cached = int(r, 0, input);
    const tokens = { input, output: int(r, 10, 4000), cached, thoughts: int(r, 0, 2000), tool: int(r, 0, 1) ? int(r, 1, 800) : 0, total: 0 };
    tokens.total = tokens.input + tokens.output + tokens.thoughts + tokens.tool;
    const tools = Array.from({ length: int(r, 0, 3) }, () => ({ id: `${pick(r, GEMINI_TOOLS)}-${hex(r, 12)}`, name: pick(r, GEMINI_TOOLS), status: pick(r, ["success", "success", "success", "error", "cancelled"] as const) }));
    const rec = {
      id,
      timestamp: at(),
      type: "gemini",
      content: CANARY,
      thoughts: [{ subject: CANARY, description: CANARY, timestamp: iso(t) }],
      tokens,
      model,
      toolCalls: tools.map((x) => ({ id: x.id, name: x.name, args: { file_path: CANARY }, result: [{ functionResponse: { response: { output: CANARY } } }], status: x.status, timestamp: iso(t) })),
    };
    return { id, model, tokens, tools, rec };
  };
  let lastUserId: string | null = null;
  for (let i = 0; i < n; i++) {
    if (o.splitAt !== undefined && i === o.splitAt) {
      linesBefore = lines.length;
      snapshot = new Map([...live].filter((e): e is [string, GemMsg] => e[1] !== null).map(([id, m]) => [id, fp(m)]));
    }
    const userId = uuid(r);
    lastUserId = userId;
    write({ id: userId, timestamp: at(), type: "user", content: [{ text: CANARY }] });
    live.set(userId, null);
    const m = gemini(uuid(r));
    // Streaming: a first write without usage, then the final record with the same id.
    if (int(r, 0, 1) === 0) write({ id: m.id, timestamp: m.rec["timestamp"], type: "gemini", content: CANARY, model: m.model });
    write(m.rec);
    live.set(m.id, m);
    if (int(r, 0, 2) === 0) write({ $set: { lastUpdated: iso(t), summary: CANARY } });
    if (int(r, 0, 2) === 0) write({ $patch: { updates: [{ id: m.id, content: CANARY, toolCalls: m.tools.map((x) => ({ id: x.id, result: [{ text: CANARY }] })) }] } });
    write({ id: uuid(r), timestamp: at(), type: "info", content: CANARY });
  }
  if (o.splitAt !== undefined && o.splitAt >= n) {
    linesBefore = lines.length;
    snapshot = new Map([...live].filter((e): e is [string, GemMsg] => e[1] !== null).map(([id, m]) => [id, fp(m)]));
  }
  // The user rewinds the last exchange: its message no longer counts.
  if (lastUserId !== null && (o.splitAt === undefined || o.splitAt < n)) {
    write({ $rewindTo: lastUserId });
    let drop = false;
    for (const id of [...live.keys()]) {
      if (id === lastUserId) drop = true;
      if (drop) live.delete(id);
    }
  }
  const finalMsgs = [...live.values()].filter((m): m is GemMsg => m !== null);
  return {
    sessionId,
    lines,
    linesBefore,
    expected: gemExpected(sessionId, finalMsgs.filter((m) => snapshot === null || snapshot.get(m.id) !== fp(m))),
    expectedAll: gemExpected(sessionId, finalMsgs),
  };
}

// ─── Aider ───────────────────────────────────────────────────────────────

/** Aider's `format_tokens` (aider/utils.py). */
export function formatAiderTokens(count: number): string {
  if (count < 1000) return String(count);
  if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
  return `${Math.round(count / 1000)}k`;
}

/**
 * Aider's `format_cost` (base_coder.py): two decimals from a cent up, else
 * `max(2, 2 - int(math.log10(v)))` decimals (Python's `int` truncates).
 */
export function formatAiderCost(v: number): string {
  if (v === 0) return "0.00";
  if (Math.abs(v) >= 0.01) return v.toFixed(2);
  return v.toFixed(Math.max(2, 2 - Math.trunc(Math.log10(Math.abs(v)))));
}

export interface AiderOptions {
  seed: number;
  /** Local start time of each run. */
  runStarts: Date[];
  /** A model with no prices: no cost lines. */
  unpriced?: boolean;
  /** Older Aider: counts printed as `1,234`. */
  commaCounts?: boolean;
}

export interface AiderFixture {
  text: string;
  /** Byte offset where each run's header starts. */
  runOffsets: number[];
  /** Usage per run, from the numbers as printed. */
  expected: ExpectedUsage[];
}

const pad = (n: number) => String(n).padStart(2, "0");
const stamp = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

export function generateAiderHistory(o: AiderOptions): AiderFixture {
  const r = rng(o.seed);
  let text = "";
  const runOffsets: number[] = [];
  const expected: ExpectedUsage[] = [];
  const fmt = (n: number) => (o.commaCounts ? n.toLocaleString("en-US") : formatAiderTokens(n));
  const parse = (s: string) => (s.endsWith("k") ? Math.round(Number(s.slice(0, -1)) * 1000) : Number(s.replace(/,/g, "")));
  for (const start of o.runStarts) {
    runOffsets.push(Buffer.byteLength(text));
    const model = pick(r, ["anthropic/claude-sonnet-4-5", "gpt-5.5", "deepseek/deepseek-chat"]);
    const e: ExpectedUsage = { sessionId: `aider ${stamp(start)}`, model, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: o.unpriced ? null : 0, tools: {} };
    text += `\n# aider chat started at ${stamp(start)}\n\n`;
    text += `> /usr/local/bin/aider --model ${model} --message ${CANARY}  \n`;
    text += `> Aider v0.86.0  \n> Main model: ${model} with diff edit format, infinite output  \n> Weak model: gpt-5.5-mini  \n`;
    text += `> Git repo: .git with 42 files  \n> Repo-map: using 4096 tokens, auto refresh  \n\n`;
    let session = 0;
    const replies = int(r, 1, 4);
    for (let i = 0; i < replies; i++) {
      text += `#### ${CANARY}  \n\n${CANARY}\n\n\`\`\`\n${CANARY}\n\`\`\`\n\n`;
      // `sent` includes the cache writes (base_coder.py adds them for Anthropic models).
      const write = int(r, 0, 2) === 0 ? int(r, 100, 5000) : 0;
      const sent = int(r, 200, 40000) + write;
      const hit = int(r, 0, 1) === 0 ? int(r, 100, 30000) : 0;
      const received = int(r, 5, 3000);
      let line = `> Tokens: ${fmt(sent)} sent`;
      if (write) line += `, ${fmt(write)} cache write`;
      if (hit) line += `, ${fmt(hit)} cache hit`;
      line += `, ${fmt(received)} received.`;
      const pSent = parse(fmt(sent));
      const pWrite = write ? parse(fmt(write)) : 0;
      e.input += Math.max(0, pSent - pWrite);
      e.cacheWrite! += pWrite;
      e.cacheRead += hit ? parse(fmt(hit)) : 0;
      e.output += parse(fmt(received));
      if (!o.unpriced) {
        const message = Number((r() * 0.2).toFixed(6)) || 0.0004;
        session += message;
        const cost = `Cost: $${formatAiderCost(message)} message, $${formatAiderCost(session)} session.`;
        e.costUsd! += Number(formatAiderCost(message));
        line += hit && write ? `  \n${cost}` : ` ${cost}`;
      }
      text += `${line}  \n\n`;
      if (int(r, 0, 2) === 0) text += `> Applied edit to src/${CANARY}.ts  \n> Commit ${hex(r, 7)} ${CANARY}  \n\n`;
    }
    if (e.costUsd !== null) e.costUsd = Math.round(e.costUsd * 1e6) / 1e6;
    expected.push(e);
  }
  return { text, runOffsets, expected };
}
