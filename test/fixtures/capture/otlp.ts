/**
 * OTLP/HTTP JSON bodies as Claude Code exports them, generated to match a
 * generated transcript (docs/designs/capture.md §14): one
 * `claude_code.api_request` event per response the transcript counts, one
 * `claude_code.tool_result` per answered tool call, plus events Skry must drop
 * (`user_prompt`, `api_error`, `assistant_response`) and attributes that carry
 * the canary (prompt text, tool input, error text, e-mail). Attribute names
 * and value types follow Claude Code's monitoring documentation; numbers are
 * sent as strings, as Claude Code does, unless `typed` asks for OTLP numbers.
 */
import { priceRequest } from "../../../src/capture/pricing";
import type { AgentUsage, ToolCallStat } from "../../../src/capture/usage";
import { CANARY, rng, type TranscriptFixture } from "./generate";

type Encoding = "attribute" | "eventName" | "body";

export interface OtlpOptions {
  seed: number;
  /** api_request events left out, as when the receiver started late. */
  drop?: number;
  /** Where the event name goes: the `event.name` attribute (Claude Code), the record's `eventName`, or its body. */
  encoding?: Encoding;
  /** Numbers as `intValue`/`doubleValue` instead of strings. */
  typed?: boolean;
  /** Records per export request. */
  batchSize?: number;
}

export interface OtlpFixture {
  logs: unknown[];
  /** Delta metric exports covering the same responses (including dropped ones). */
  metrics: unknown[];
  expected: AgentUsage;
  /** What the metric sums alone must give. */
  expectedFromMetrics: Pick<AgentUsage, "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens" | "costUsd" | "model">;
}

type Attr = { key: string; value: Record<string, unknown> };

const s = (key: string, v: string): Attr => ({ key, value: { stringValue: v } });

function n(key: string, v: number, typed: boolean, int = true): Attr {
  if (!typed) return s(key, String(v));
  return { key, value: int ? { intValue: String(v) } : { doubleValue: v } };
}

const nanos = (ms: number) => `${BigInt(ms) * 1_000_000n}`;

function standard(sessionId: string): Attr[] {
  return [
    s("session.id", sessionId),
    s("user.id", "u-1"),
    s("user.email", `${CANARY}@example.com`),
    s("organization.id", "org-1"),
    s("terminal.type", "vscode"),
  ];
}

function record(name: string, at: number, attrs: Attr[], encoding: Encoding, seq: number): Record<string, unknown> {
  const all = [...attrs, s("event.timestamp", new Date(at).toISOString()), s("event.sequence", String(seq))];
  if (encoding === "attribute") all.push(s("event.name", name));
  return {
    timeUnixNano: nanos(at),
    observedTimeUnixNano: nanos(at + 3),
    severityNumber: 9,
    // Only the chosen place names the event, so each way of reading it is tested on its own.
    body: { stringValue: encoding === "body" ? `claude_code.${name}` : "event" },
    ...(encoding === "eventName" ? { eventName: `claude_code.${name}` } : {}),
    attributes: all,
  };
}

function wrap(records: Record<string, unknown>[], batch: number): unknown[] {
  const bodies: unknown[] = [];
  for (let i = 0; i < records.length; i += batch) {
    bodies.push({
      resourceLogs: [
        {
          resource: { attributes: [s("service.name", "claude-code"), s("service.version", "2.1.351"), s("host.arch", "x64")] },
          scopeLogs: [{ scope: { name: "com.anthropic.claude_code.events", version: "2.1.351" }, logRecords: records.slice(i, i + batch) }],
        },
      ],
    });
  }
  return bodies;
}

/** Claude Code reports its own cost; a model the table lacks still gets one. */
function reportedMicros(r: TranscriptFixture["counted"][number]): number {
  const usd = priceRequest({
    model: r.model,
    inputTokens: r.input,
    outputTokens: r.output,
    cacheReadTokens: r.cacheRead,
    cacheWrite5mTokens: r.cacheWrite5m,
    cacheWrite1hTokens: r.cacheWrite1h,
  });
  return Math.round((usd ?? 0.0123) * 1e6);
}

export function generateOtlp(fx: TranscriptFixture, opts: OtlpOptions): OtlpFixture {
  const r = rng(opts.seed);
  const encoding = opts.encoding ?? "attribute";
  const typed = opts.typed ?? false;
  const inWin = (t: number) => t >= fx.window.startMs && t <= fx.window.endMs;
  const records: Record<string, unknown>[] = [];
  let seq = 0;
  const dropAt = new Set<number>();
  while (dropAt.size < Math.min(opts.drop ?? 0, fx.counted.length)) dropAt.add(Math.floor(r() * fx.counted.length));

  let input = 0, output = 0, cacheRead = 0, cacheWrite = 0, micros = 0;
  const outByModel = new Map<string, number>();
  const responsesByModel: Record<string, number> = {};
  const requestIds: string[] = [];
  fx.counted.forEach((resp, i) => {
    if (r() < 0.2) {
      records.push(record("user_prompt", resp.at - 400, [...standard(fx.sessionId), s("prompt", `${CANARY} prompt`), n("prompt_length", 40, typed), s("prompt.id", "p-1")], encoding, seq++));
    }
    if (dropAt.has(i)) return;
    const m = reportedMicros(resp);
    records.push(
      record(
        "api_request",
        resp.at,
        [
          ...standard(fx.sessionId),
          s("model", resp.model),
          s("cost_usd", String(m / 1e6)),
          n("cost_usd_micros", m, typed),
          n("duration_ms", 900 + Math.floor(r() * 5000), typed),
          n("ttft_ms", 300, typed),
          n("input_tokens", resp.input, typed),
          n("output_tokens", resp.output, typed),
          n("cache_read_tokens", resp.cacheRead, typed),
          n("cache_creation_tokens", resp.cacheWrite5m + resp.cacheWrite1h, typed),
          n("cache_creation_5m_tokens", resp.cacheWrite5m, typed),
          n("cache_creation_1h_tokens", resp.cacheWrite1h, typed),
          ...(resp.requestId !== null ? [s("request_id", resp.requestId)] : []),
          s("client_request_id", `c-${resp.messageId}`),
          s("speed", "normal"),
          s("query_source", resp.sidechain ? "subagent" : "repl_main_thread"),
          s("prompt.id", `${CANARY}-prompt-id`),
        ],
        encoding,
        seq++
      )
    );
    input += resp.input;
    output += resp.output;
    cacheRead += resp.cacheRead;
    cacheWrite += resp.cacheWrite5m + resp.cacheWrite1h;
    micros += m;
    outByModel.set(resp.model, (outByModel.get(resp.model) ?? 0) + resp.output);
    responsesByModel[resp.model] = (responsesByModel[resp.model] ?? 0) + 1;
    if (resp.requestId !== null) requestIds.push(resp.requestId);
    if (r() < 0.1) {
      records.push(record("api_error", resp.at + 1, [...standard(fx.sessionId), s("model", resp.model), s("error", `${CANARY} overloaded`), s("status_code", "529")], encoding, seq++));
    }
    if (r() < 0.2) {
      records.push(record("assistant_response", resp.at + 2, [...standard(fx.sessionId), s("response", `${CANARY} answer`), n("response_length", 12, typed)], encoding, seq++));
    }
  });

  const tools = new Map<string, ToolCallStat>();
  for (const t of fx.toolResults) {
    records.push(
      record(
        "tool_result",
        t.at,
        [
          ...standard(fx.sessionId),
          s("tool_name", t.name),
          s("tool_use_id", t.id),
          s("success", t.error ? "false" : "true"),
          n("duration_ms", t.durationMs, typed),
          ...(t.error ? [s("error_type", "ShellError"), s("error", `${CANARY} failure`)] : []),
          s("decision_type", "accept"),
          s("decision_source", "config"),
          s("tool_input", JSON.stringify({ command: CANARY })),
          s("tool_parameters", JSON.stringify({ bash_command: CANARY })),
        ],
        encoding,
        seq++
      )
    );
    if (!inWin(t.at)) continue;
    const stat = tools.get(t.name) ?? { name: t.name, count: 0, errors: 0, totalMs: null };
    stat.count++;
    if (t.error) stat.errors++;
    stat.totalMs = (stat.totalMs ?? 0) + t.durationMs;
    tools.set(t.name, stat);
  }
  // Another session's events are in the same store and must not be counted.
  records.push(record("api_request", fx.window.startMs + 1000, [s("session.id", "other-session"), s("model", "claude-opus-5-5"), n("output_tokens", 999, typed), n("cost_usd_micros", 5_000_000, typed)], encoding, seq++));
  // Shuffle: exports arrive in batches, not in order.
  for (let i = records.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [records[i], records[j]] = [records[j]!, records[i]!];
  }

  let model: string | null = null;
  let best = -1;
  for (const [m, o] of [...outByModel].sort(([a], [b]) => (a < b ? -1 : 1))) if (o > best) [best, model] = [o, m];
  const times = [
    ...fx.counted.filter((_, i) => !dropAt.has(i)).map((c) => c.at),
    ...fx.toolResults.filter((t) => inWin(t.at)).map((t) => t.at),
  ];
  const apiCount = fx.counted.length - dropAt.size;
  const expected: AgentUsage = {
    source: "claude-code-otel",
    agentSessionId: fx.sessionId,
    model,
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    costUsd: apiCount === 0 ? null : micros / 1e6,
    costSource: apiCount === 0 ? null : "reported",
    toolCalls: [...tools.values()].sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : 1)),
    startedAt: times.length ? new Date(Math.min(...times)).toISOString() : null,
    endedAt: times.length ? new Date(Math.max(...times)).toISOString() : null,
    activeMs: null,
    parseStats: null,
    requestIds: [...requestIds].sort(),
    responsesByModel,
    complete: apiCount > 0 && dropAt.size === 0,
  };

  // Metrics: delta sums per model and token type, every response, in two exports.
  const half = fx.window.startMs + Math.floor((fx.window.endMs - fx.window.startMs) / 2);
  const intervals: Array<[number, number]> = [
    [fx.window.startMs, half],
    [half, fx.window.endMs],
  ];
  const mInput = new Map<string, number[]>();
  const mOut = new Map<string, number[]>();
  const mRead = new Map<string, number[]>();
  const mWrite = new Map<string, number[]>();
  const mCost = new Map<string, number[]>();
  const add = (map: Map<string, number[]>, model: string, slot: number, v: number) => {
    const a = map.get(model) ?? [0, 0];
    a[slot] = a[slot]! + v;
    map.set(model, a);
  };
  let mi = 0, mo = 0, mr = 0, mw = 0, mc = 0;
  const mOutByModel = new Map<string, number>();
  for (const resp of fx.counted) {
    const slot = resp.at < half ? 0 : 1;
    const m = reportedMicros(resp) / 1e6;
    add(mInput, resp.model, slot, resp.input);
    add(mOut, resp.model, slot, resp.output);
    add(mRead, resp.model, slot, resp.cacheRead);
    add(mWrite, resp.model, slot, resp.cacheWrite5m + resp.cacheWrite1h);
    add(mCost, resp.model, slot, m);
    mi += resp.input;
    mo += resp.output;
    mr += resp.cacheRead;
    mw += resp.cacheWrite5m + resp.cacheWrite1h;
    mc += m;
    mOutByModel.set(resp.model, (mOutByModel.get(resp.model) ?? 0) + resp.output);
  }
  let mModel: string | null = null;
  best = -1;
  for (const [m, o] of [...mOutByModel].sort(([a], [b]) => (a < b ? -1 : 1))) if (o > best) [best, mModel] = [o, m];
  const metrics = intervals.map(([start, end], slot) => {
    const points = (map: Map<string, number[]>, extra: Attr[]) =>
      [...map].map(([model, v]) => ({
        attributes: [...standard(fx.sessionId), s("model", model), ...extra],
        startTimeUnixNano: nanos(start),
        timeUnixNano: nanos(end),
        asDouble: v[slot]!,
      }));
    const sum = (name: string, unit: string, dataPoints: unknown[]) => ({ name, unit, sum: { aggregationTemporality: 1, isMonotonic: true, dataPoints } });
    return {
      resourceMetrics: [
        {
          resource: { attributes: [s("service.name", "claude-code")] },
          scopeMetrics: [
            {
              scope: { name: "com.anthropic.claude_code", version: "2.1.351" },
              metrics: [
                sum("claude_code.cost.usage", "USD", points(mCost, [])),
                sum("claude_code.token.usage", "tokens", [
                  ...points(mInput, [s("type", "input")]),
                  ...points(mOut, [s("type", "output")]),
                  ...points(mRead, [s("type", "cacheRead")]),
                  ...points(mWrite, [s("type", "cacheCreation")]),
                ]),
                sum("claude_code.session.count", "", [{ attributes: standard(fx.sessionId), startTimeUnixNano: nanos(start), timeUnixNano: nanos(end), asInt: "1" }]),
              ],
            },
          ],
        },
      ],
    };
  });
  return {
    logs: wrap(records, opts.batchSize ?? 25),
    metrics,
    expected,
    expectedFromMetrics: { inputTokens: mi, outputTokens: mo, cacheReadTokens: mr, cacheWriteTokens: mw, costUsd: mc, model: mModel },
  };
}
