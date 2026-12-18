/**
 * OTLP/HTTP JSON bodies from Claude Code (docs/designs/capture.md §7.1).
 *
 * Checked against Claude Code's monitoring documentation (December 2026,
 * Claude Code 2.1.351): events are log records whose `event.name` attribute
 * is the short name (`api_request`, `tool_result`) and whose documented event
 * name is `claude_code.<name>`; the OpenTelemetry SDK may also put that name
 * in the record's `eventName` field or its body, so all three are accepted.
 * Every attribute value may arrive as `stringValue` (Claude Code sends most
 * numbers as strings), `intValue` (a JSON number or a decimal string, as the
 * protobuf JSON mapping allows) or `doubleValue`.
 *
 * Only an allow-list is kept: the identifiers, counts, durations, costs and
 * names below, each checked against a strict pattern. Prompts, tool input,
 * error text, e-mail addresses and every other attribute are never read into
 * a value that is stored or logged (threat C1).
 */

/** A kept `claude_code.api_request` event. */
export interface ApiRequestEvent {
  kind: "api_request";
  sessionId: string;
  timeMs: number;
  /** De-duplicates retried exports: request id, else client request id, else sequence. */
  key: string;
  requestId: string | null;
  model: string | null;
  /** USD; from `cost_usd_micros` when present (exact), else `cost_usd`. Null when absent. */
  costUsd: number | null;
  durationMs: number | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

/** A kept `claude_code.tool_result` event. */
export interface ToolResultEvent {
  kind: "tool_result";
  sessionId: string;
  timeMs: number;
  key: string;
  toolName: string;
  success: boolean;
  durationMs: number | null;
}

export type OtelEvent = ApiRequestEvent | ToolResultEvent;

/** A data point of `claude_code.cost.usage` or `claude_code.token.usage`. */
export interface MetricPoint {
  sessionId: string;
  metric: "cost" | "tokens";
  /** Token kind (`input`, `output`, `cacheRead`, `cacheCreation`); empty for cost. */
  type: string;
  model: string;
  temporality: "delta" | "cumulative";
  startMs: number;
  endMs: number;
  value: number;
}

export interface ParsedBody<T> {
  kept: T[];
  /** Records or points read, kept or not. */
  seen: number;
}

/** Claude Code session ids are UUIDs; anything else is not a session this store can match. */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:@/[\]-]{0,127}$/;
const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
/** Built-in tools (`Read`) and MCP tools (`mcp__server__tool`). */
const TOOL_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$/;
const TOKEN_TYPES = new Set(["input", "output", "cacheRead", "cacheCreation"]);

type Attrs = Map<string, unknown>;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function list(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

/** The scalar inside an OTLP `AnyValue`; arrays and key-value lists are not needed and come back undefined. */
function anyValue(v: unknown): unknown {
  if (!isObject(v)) return undefined;
  if ("stringValue" in v) return v["stringValue"];
  if ("intValue" in v) return v["intValue"];
  if ("doubleValue" in v) return v["doubleValue"];
  if ("boolValue" in v) return v["boolValue"];
  return undefined;
}

/** The attributes a kept record may use, read once; other keys are skipped without reading their values. */
const WANTED = new Set([
  "event.name",
  "event.timestamp",
  "event.sequence",
  "session.id",
  "model",
  "cost_usd",
  "cost_usd_micros",
  "duration_ms",
  "input_tokens",
  "output_tokens",
  "cache_read_tokens",
  "cache_creation_tokens",
  "request_id",
  "client_request_id",
  "tool_name",
  "tool_use_id",
  "success",
  "type",
]);

function attrs(v: unknown): Attrs {
  const out: Attrs = new Map();
  for (const kv of list(v)) {
    if (!isObject(kv) || typeof kv["key"] !== "string" || !WANTED.has(kv["key"])) continue;
    out.set(kv["key"], anyValue(kv["value"]));
  }
  return out;
}

function str(v: unknown, pattern: RegExp): string | null {
  return typeof v === "string" && pattern.test(v) ? v : null;
}

/** A finite, non-negative number from a JSON number or a decimal string. */
function num(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) && v >= 0 ? v : null;
  if (typeof v === "string" && /^\d+(\.\d+)?([eE][+-]?\d+)?$/.test(v)) {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function count(v: unknown): number {
  const n = num(v);
  return n === null ? 0 : Math.round(n);
}

/** Unix nanoseconds (number or decimal string) to milliseconds; null for 0 or garbage. */
function nanosToMs(v: unknown): number | null {
  if (typeof v === "string" && /^\d{1,25}$/.test(v)) {
    const ms = Number(BigInt(v) / 1_000_000n);
    return ms > 0 ? ms : null;
  }
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return Math.floor(v / 1e6);
  return null;
}

function eventName(record: Record<string, unknown>, a: Attrs): string | null {
  const candidates = [a.get("event.name"), record["eventName"], anyValue(record["body"])];
  for (const c of candidates) {
    if (typeof c !== "string") continue;
    const name = c.startsWith("claude_code.") ? c.slice("claude_code.".length) : c;
    if (name === "api_request" || name === "tool_result") return name;
  }
  return null;
}

function recordTime(record: Record<string, unknown>, a: Attrs, receivedMs: number): number {
  const t = nanosToMs(record["timeUnixNano"]);
  if (t !== null) return t;
  const ts = a.get("event.timestamp");
  if (typeof ts === "string") {
    const parsed = Date.parse(ts);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return nanosToMs(record["observedTimeUnixNano"]) ?? receivedMs;
}

/** Session id from the record's attributes, else from its resource (Claude Code puts standard attributes on the record). */
function sessionOf(a: Attrs, resource: Attrs): string | null {
  return str(a.get("session.id"), SESSION_ID) ?? str(resource.get("session.id"), SESSION_ID);
}

/** Parses an `ExportLogsServiceRequest`, keeping only the two events Skry uses. */
export function parseLogs(body: unknown, receivedMs: number): ParsedBody<OtelEvent> {
  const kept: OtelEvent[] = [];
  let seen = 0;
  if (!isObject(body)) return { kept, seen };
  for (const rl of list(body["resourceLogs"])) {
    if (!isObject(rl)) continue;
    const resource = attrs(isObject(rl["resource"]) ? rl["resource"]["attributes"] : undefined);
    for (const sl of list(rl["scopeLogs"])) {
      if (!isObject(sl)) continue;
      for (const record of list(sl["logRecords"])) {
        seen++;
        if (!isObject(record)) continue;
        const a = attrs(record["attributes"]);
        const name = eventName(record, a);
        if (name === null) continue;
        const sessionId = sessionOf(a, resource);
        if (sessionId === null) continue;
        const timeMs = recordTime(record, a, receivedMs);
        const seq = num(a.get("event.sequence"));
        const fallbackKey = `seq:${seq ?? "-"}:${timeMs}`;
        if (name === "api_request") {
          const requestId = str(a.get("request_id"), REQUEST_ID);
          const clientId = str(a.get("client_request_id"), REQUEST_ID);
          const micros = num(a.get("cost_usd_micros"));
          const usd = num(a.get("cost_usd"));
          kept.push({
            kind: "api_request",
            sessionId,
            timeMs,
            key: requestId !== null ? `req:${requestId}` : clientId !== null ? `client:${clientId}` : fallbackKey,
            requestId,
            model: str(a.get("model"), MODEL),
            costUsd: micros !== null ? micros / 1e6 : usd,
            durationMs: num(a.get("duration_ms")),
            inputTokens: count(a.get("input_tokens")),
            outputTokens: count(a.get("output_tokens")),
            cacheReadTokens: count(a.get("cache_read_tokens")),
            cacheCreationTokens: count(a.get("cache_creation_tokens")),
          });
        } else {
          const toolName = str(a.get("tool_name"), TOOL_NAME);
          if (toolName === null) continue;
          const useId = str(a.get("tool_use_id"), REQUEST_ID);
          const success = a.get("success");
          kept.push({
            kind: "tool_result",
            sessionId,
            timeMs,
            key: useId !== null ? `use:${useId}` : fallbackKey,
            toolName,
            success: !(success === false || success === "false"),
            durationMs: num(a.get("duration_ms")),
          });
        }
      }
    }
  }
  return { kept, seen };
}

/** OTLP `AggregationTemporality`: 1 delta, 2 cumulative (the JSON mapping may also spell the enum name). */
function temporality(v: unknown): "delta" | "cumulative" | null {
  if (v === 1 || v === "AGGREGATION_TEMPORALITY_DELTA") return "delta";
  if (v === 2 || v === "AGGREGATION_TEMPORALITY_CUMULATIVE") return "cumulative";
  return null;
}

/** Parses an `ExportMetricsServiceRequest`, keeping the cost and token sums. */
export function parseMetrics(body: unknown): ParsedBody<MetricPoint> {
  const kept: MetricPoint[] = [];
  let seen = 0;
  if (!isObject(body)) return { kept, seen };
  for (const rm of list(body["resourceMetrics"])) {
    if (!isObject(rm)) continue;
    const resource = attrs(isObject(rm["resource"]) ? rm["resource"]["attributes"] : undefined);
    for (const sm of list(rm["scopeMetrics"])) {
      if (!isObject(sm)) continue;
      for (const metric of list(sm["metrics"])) {
        if (!isObject(metric)) continue;
        const name = metric["name"];
        const kind = name === "claude_code.cost.usage" ? "cost" : name === "claude_code.token.usage" ? "tokens" : null;
        const sum = metric["sum"];
        if (kind === null || !isObject(sum)) {
          seen += isObject(sum) ? list(sum["dataPoints"]).length : 0;
          continue;
        }
        const temp = temporality(sum["aggregationTemporality"]);
        for (const p of list(sum["dataPoints"])) {
          seen++;
          if (!isObject(p) || temp === null) continue;
          const a = attrs(p["attributes"]);
          const sessionId = sessionOf(a, resource);
          const value = num(p["asDouble"]) ?? num(p["asInt"]);
          const endMs = nanosToMs(p["timeUnixNano"]);
          if (sessionId === null || value === null || endMs === null) continue;
          const type = kind === "tokens" ? a.get("type") : "";
          if (kind === "tokens" && (typeof type !== "string" || !TOKEN_TYPES.has(type))) continue;
          kept.push({
            sessionId,
            metric: kind,
            type: type as string,
            model: str(a.get("model"), MODEL) ?? "",
            temporality: temp,
            startMs: nanosToMs(p["startTimeUnixNano"]) ?? endMs,
            endMs,
            value,
          });
        }
      }
    }
  }
  return { kept, seen };
}
