import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CANARY, generateClaudeTranscript } from "../../test/fixtures/capture/generate";
import { generateOtlp } from "../../test/fixtures/capture/otlp";
import { resolveCost } from "../run/wiring";
import { DEFAULT_CONFIG } from "../types";
import type { Db } from "../db/driver";
import { parseLogs, parseMetrics } from "./otlp";
import { covers, readOtelUsage } from "./reader";
import { MAX_BODY_BYTES, startReceiver, type Receiver } from "./server";
import { eventsFor, openOtelStore, openOtelStoreReadOnly, purgeExpired, RETENTION_MS, skryDataRoot, storeTelemetry } from "./store";

let tmp: string;
let db: Db;
let receiver: Receiver | null = null;

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "skry-otel-")));
  db = openOtelStore(path.join(tmp, "data", "otel.db"));
});
afterEach(async () => {
  await receiver?.close();
  receiver = null;
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function request(port: number, opts: { method?: string; path?: string; headers?: Record<string, string>; body?: Buffer | string; chunked?: Buffer[] }): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, method: opts.method ?? "POST", path: opts.path ?? "/v1/logs", headers: { Host: `127.0.0.1:${port}`, ...opts.headers } },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      }
    );
    req.on("error", (err: NodeJS.ErrnoException) => {
      // The receiver may close the socket after answering 413 while the client is still writing.
      if (err.code === "ECONNRESET" || err.code === "EPIPE") resolve({ status: -1, headers: {}, body: "" });
      else reject(err);
    });
    if (opts.chunked) {
      for (const c of opts.chunked) req.write(c);
      req.end();
    } else req.end(opts.body);
  });
}

const json = (v: unknown) => ({ headers: { "Content-Type": "application/json" }, body: JSON.stringify(v) });

async function serve(): Promise<number> {
  receiver = await startReceiver({ db, port: 0 });
  return receiver.port;
}

function fixture(seed: number, extra: Parameters<typeof generateClaudeTranscript>[1] = { seed }) {
  return generateClaudeTranscript(path.join(tmp, `claude-${seed}-${Math.random().toString(36).slice(2)}`), { subagents: 1, ...extra, seed });
}

describe("OTLP JSON parsing", () => {
  for (const encoding of ["attribute", "eventName", "body"] as const) {
    for (const typed of [false, true]) {
      it(`keeps api_request and tool_result events named by ${encoding}, numbers ${typed ? "typed" : "as strings"}`, () => {
        const fx = fixture(11);
        const o = generateOtlp(fx, { seed: 11, encoding, typed });
        const kept = o.logs.flatMap((b) => parseLogs(b, Date.now()).kept).filter((e) => e.sessionId === fx.sessionId);
        const api = kept.filter((e) => e.kind === "api_request");
        expect(api).toHaveLength(fx.counted.length);
        expect(api.reduce((a, e) => a + (e.kind === "api_request" ? e.outputTokens : 0), 0)).toBe(o.expected.outputTokens);
        expect(kept.filter((e) => e.kind === "tool_result")).toHaveLength(fx.toolResults.length);
        expect(JSON.stringify(kept)).not.toContain(CANARY);
      });
    }
  }

  it("prefers the exact cost in micro-dollars and reads intValue as a JSON number", () => {
    const body = {
      resourceLogs: [
        {
          scopeLogs: [
            {
              logRecords: [
                {
                  timeUnixNano: 1_766_000_000_000_000_000,
                  attributes: [
                    { key: "event.name", value: { stringValue: "api_request" } },
                    { key: "session.id", value: { stringValue: "s-1" } },
                    { key: "cost_usd", value: { doubleValue: 0.1 } },
                    { key: "cost_usd_micros", value: { intValue: 123456 } },
                    { key: "output_tokens", value: { intValue: 7 } },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };
    const [e] = parseLogs(body, 0).kept;
    expect(e).toMatchObject({ kind: "api_request", sessionId: "s-1", costUsd: 0.123456, outputTokens: 7, timeMs: 1_766_000_000_000 });
  });

  it("drops records without a session id, other events, and identifiers that are not plain ids", () => {
    const rec = (attrs: Array<[string, string]>) => ({ attributes: attrs.map(([key, v]) => ({ key, value: { stringValue: v } })) });
    const body = {
      resourceLogs: [
        {
          scopeLogs: [
            {
              logRecords: [
                rec([["event.name", "api_request"]]),
                rec([["event.name", "user_prompt"], ["session.id", "s"], ["prompt", CANARY]]),
                rec([["event.name", "tool_result"], ["session.id", "s"], ["tool_name", `${CANARY} rm -rf /`]]),
                rec([["event.name", "api_request"], ["session.id", "s"], ["model", "x".repeat(300)], ["request_id", "req 1"]]),
                "not an object",
              ],
            },
          ],
        },
      ],
    };
    const { kept, seen } = parseLogs(body, 5);
    expect(seen).toBe(5);
    expect(kept).toEqual([
      { kind: "api_request", sessionId: "s", timeMs: 5, key: "seq:-:5", requestId: null, model: null, costUsd: null, durationMs: null, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 },
    ]);
  });

  it("keeps cost and token sums from metrics, delta and cumulative, and nothing else", () => {
    const fx = fixture(12);
    const o = generateOtlp(fx, { seed: 12 });
    const points = o.metrics.flatMap((b) => parseMetrics(b).kept);
    expect(new Set(points.map((p) => p.metric))).toEqual(new Set(["cost", "tokens"]));
    expect(points.filter((p) => p.metric === "tokens" && p.type === "output").reduce((a, p) => a + p.value, 0)).toBe(o.expectedFromMetrics.outputTokens);
    expect(parseMetrics({ resourceMetrics: [{ scopeMetrics: [{ metrics: [{ name: "claude_code.cost.usage", sum: { aggregationTemporality: 2, dataPoints: [{ attributes: [{ key: "session.id", value: { stringValue: "s" } }], timeUnixNano: "2000000000", asDouble: 1.5 }] } }] }] }] }).kept).toEqual([
      { sessionId: "s", metric: "cost", type: "", model: "", temporality: "cumulative", startMs: 2000, endMs: 2000, value: 1.5 },
    ]);
    expect(parseLogs(null, 0)).toEqual({ kept: [], seen: 0 });
    expect(parseMetrics([1, 2])).toEqual({ kept: [], seen: 0 });
  });
});

describe("OTLP usage for a session: contract with generated exports", () => {
  for (const seed of [21, 22, 23]) {
    it(`reports the cost of complete events (seed ${seed})`, async () => {
      const fx = fixture(seed, { seed, outsideWindow: 2 });
      const o = generateOtlp(fx, { seed });
      const port = await serve();
      for (const body of o.logs) expect((await request(port, json(body))).status).toBe(200);
      // A retried export must not count twice.
      expect((await request(port, json(o.logs[0]))).status).toBe(200);
      const u = readOtelUsage(db, fx.sessionId, fx.window, fx.expected)!;
      const e = o.expected;
      expect(u).toMatchObject({
        source: "claude-code-otel",
        agentSessionId: fx.sessionId,
        model: e.model,
        inputTokens: e.inputTokens,
        outputTokens: e.outputTokens,
        cacheReadTokens: e.cacheReadTokens,
        cacheWriteTokens: e.cacheWriteTokens,
        costSource: "reported",
        toolCalls: e.toolCalls,
        startedAt: e.startedAt,
        endedAt: e.endedAt,
        requestIds: e.requestIds,
        responsesByModel: e.responsesByModel,
        complete: true,
      });
      expect(u.costUsd).toBeCloseTo(e.costUsd!, 9);
      const cost = resolveCost({ usage: [fx.expected, u], agentIdentified: true, linesAdded: 1, linesRemoved: 0 }, DEFAULT_CONFIG.cost);
      expect(cost.cost_source).toBe("reported");
      expect(cost.cost_usd).toBeCloseTo(e.costUsd!, 9);
    });
  }

  it("is incomplete when an event is missing, so the transcript is priced instead", async () => {
    const fx = fixture(31);
    const o = generateOtlp(fx, { seed: 31, drop: 1 });
    storeTelemetry(db, o.logs.flatMap((b) => parseLogs(b, 1).kept), [], 1);
    const u = readOtelUsage(db, fx.sessionId, fx.window, fx.expected)!;
    expect(u.complete).toBe(false);
    const cost = resolveCost({ usage: [fx.expected, u], agentIdentified: true, linesAdded: 1, linesRemoved: 0 }, DEFAULT_CONFIG.cost);
    expect(cost.cost_source).toBe("priced");
    expect(cost.cost_usd).toBeCloseTo(fx.expected.costUsd!, 9);
  });

  it("compares responses per model when the transcript has no request ids", () => {
    const fx = fixture(32, { seed: 32, noRequestIds: true });
    expect(fx.expected.requestIds).toEqual([]);
    const complete = generateOtlp(fx, { seed: 32 });
    storeTelemetry(db, complete.logs.flatMap((b) => parseLogs(b, 1).kept), [], 1);
    expect(readOtelUsage(db, fx.sessionId, fx.window, fx.expected)!.complete).toBe(true);
    const rows = eventsFor(db, fx.sessionId, fx.window);
    expect(covers(fx.expected, rows.filter((r) => r.kind === "api_request").slice(0, -1))).toBe(false);
  });

  it("uses metric sums only when there is no readable transcript and no event", () => {
    const fx = fixture(33);
    const o = generateOtlp(fx, { seed: 33 });
    storeTelemetry(db, [], o.metrics.flatMap((b) => parseMetrics(b).kept), 1);
    expect(readOtelUsage(db, fx.sessionId, fx.window, fx.expected)).toBeNull();
    const u = readOtelUsage(db, fx.sessionId, fx.window, null)!;
    const m = o.expectedFromMetrics;
    expect(u).toMatchObject({ inputTokens: m.inputTokens, outputTokens: m.outputTokens, cacheReadTokens: m.cacheReadTokens, cacheWriteTokens: m.cacheWriteTokens, model: m.model, costSource: "reported", complete: true });
    expect(u.costUsd).toBeCloseTo(m.costUsd!, 9);
    const failed = { ...fx.expected, parseStats: { ...fx.expected.parseStats!, failed: true } };
    expect(readOtelUsage(db, fx.sessionId, fx.window, failed)?.outputTokens).toBe(m.outputTokens);
    expect(readOtelUsage(db, "nobody", fx.window, null)).toBeNull();
  });

  it("counts a delta point in exactly one of two adjacent windows (turns)", () => {
    const d = (startMs: number, endMs: number, value: number) => ({ sessionId: "s", metric: "cost" as const, type: "", model: "m", temporality: "delta" as const, startMs, endMs, value });
    const t = (startMs: number, endMs: number, value: number) => ({ sessionId: "s", metric: "tokens" as const, type: "output", model: "m", temporality: "delta" as const, startMs, endMs, value });
    // Exports every 60 s; turn 1 is [0, 90 s], turn 2 is (90 s, 200 s]. The point [60 s, 120 s] spans the boundary.
    storeTelemetry(db, [], [d(0, 60_000, 1), d(60_000, 120_000, 2), d(120_000, 180_000, 4), t(0, 60_000, 10), t(60_000, 120_000, 20), t(120_000, 180_000, 40)], 1);
    const first = readOtelUsage(db, "s", { startMs: 0, endMs: 90_000 }, null)!;
    const second = readOtelUsage(db, "s", { startMs: 90_000, endMs: 200_000 }, null)!;
    expect(first.costUsd! + second.costUsd!).toBeCloseTo(7, 9);
    expect(first.outputTokens! + second.outputTokens!).toBe(70);
    expect(first).toMatchObject({ costUsd: 1, outputTokens: 10, complete: false });
    expect(second).toMatchObject({ costUsd: 6, outputTokens: 60, complete: true });
    // A window that contains every point it overlaps is complete.
    expect(readOtelUsage(db, "s", { startMs: 0, endMs: 200_000 }, null)).toMatchObject({ costUsd: 7, complete: true });
  });

  it("takes the growth of a cumulative series inside the window", () => {
    const p = (endMs: number, value: number) => ({ sessionId: "s", metric: "cost" as const, type: "", model: "m", temporality: "cumulative" as const, startMs: 0, endMs, value });
    storeTelemetry(db, [], [p(1000, 1), p(5000, 3), p(9000, 4.5), p(20_000, 9)], 1);
    expect(readOtelUsage(db, "s", { startMs: 2000, endMs: 10_000 }, null)!.costUsd).toBeCloseTo(3.5, 9);
  });

  it("deletes rows after 30 days", () => {
    const fx = fixture(34);
    const o = generateOtlp(fx, { seed: 34 });
    const now = Date.parse("2026-12-18T12:00:00Z");
    storeTelemetry(db, o.logs.flatMap((b) => parseLogs(b, now).kept), o.metrics.flatMap((b) => parseMetrics(b).kept), now - RETENTION_MS - 1);
    expect(eventsFor(db, fx.sessionId, fx.window).length).toBeGreaterThan(0);
    expect(purgeExpired(db, now)).toBeGreaterThan(0);
    expect(eventsFor(db, fx.sessionId, fx.window)).toEqual([]);
  });

  it("opens a missing or foreign store as absent", () => {
    expect(openOtelStoreReadOnly(path.join(tmp, "none.db"))).toBeNull();
    fs.writeFileSync(path.join(tmp, "bad.db"), "not sqlite");
    expect(openOtelStoreReadOnly(path.join(tmp, "bad.db"))).toBeNull();
  });

  it("puts the store in a per-user data directory, never a relative path", () => {
    expect(skryDataRoot({ SKRY_DATA_DIR: tmp })).toBe(tmp);
    expect(skryDataRoot({ SKRY_DATA_DIR: "rel", LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" }, "win32")).toBe(path.join("C:\\Users\\u\\AppData\\Local", "skry"));
    expect(skryDataRoot({ HOME: "/home/u", XDG_DATA_HOME: "rel" }, "linux")).toBe(path.join("/home/u", ".local", "share", "skry"));
    expect(skryDataRoot({ HOME: "/home/u", XDG_DATA_HOME: "/data" }, "linux")).toBe(path.join("/data", "skry"));
    expect(skryDataRoot({ HOME: "/Users/u" }, "darwin")).toBe(path.join("/Users/u", "Library", "Application Support", "skry"));
  });
});

describe("skry otel serve: the receiver (threat C5)", () => {
  it("accepts OTLP JSON on /v1/logs and /v1/metrics and answers without CORS headers", async () => {
    const port = await serve();
    const ok = await request(port, json({ resourceLogs: [] }));
    expect(ok).toMatchObject({ status: 200, body: "{}" });
    expect(ok.headers["content-type"]).toBe("application/json");
    expect((await request(port, { ...json({ resourceMetrics: [] }), path: "/v1/metrics" })).status).toBe(200);
    expect((await request(port, { ...json({}), headers: { "Content-Type": "application/json; charset=utf-8" } })).status).toBe(200);
    const pre = await request(port, { method: "OPTIONS", headers: { Origin: "http://evil.test", "Access-Control-Request-Method": "POST" } });
    expect(pre.status).toBe(403);
    for (const r of [ok, pre]) expect(Object.keys(r.headers).filter((h) => h.startsWith("access-control-"))).toEqual([]);
  });

  it("refuses other Host names, so DNS rebinding cannot reach it", async () => {
    const port = await serve();
    expect((await request(port, { ...json({}), headers: { Host: `evil.test:${port}`, "Content-Type": "application/json" } })).status).toBe(403);
    expect((await request(port, { ...json({}), headers: { Host: `127.0.0.1:${port + 1}`, "Content-Type": "application/json" } })).status).toBe(403);
    expect((await request(port, { ...json({}), headers: { Host: "127.0.0.1", "Content-Type": "application/json" } })).status).toBe(403);
    expect((await request(port, { ...json({}), headers: { Host: `LOCALHOST:${port}`, "Content-Type": "application/json" } })).status).toBe(200);
  });

  it("refuses requests from web pages even with the right Host", async () => {
    const port = await serve();
    expect((await request(port, { ...json({}), headers: { "Content-Type": "application/json", Origin: "http://localhost:3000" } })).status).toBe(403);
  });

  it("answers protobuf with 415 and the variable to set; other types with 415", async () => {
    const port = await serve();
    const pb = await request(port, { headers: { "Content-Type": "application/x-protobuf" }, body: Buffer.from([10, 0]) });
    expect(pb.status).toBe(415);
    expect(JSON.parse(pb.body).message).toContain("OTEL_EXPORTER_OTLP_PROTOCOL=http/json");
    expect((await request(port, { headers: { "Content-Type": "text/plain" }, body: "{}" })).status).toBe(415);
    expect((await request(port, { body: "{}" })).status).toBe(415);
  });

  it("answers 400 for bad JSON, 404 for other paths, 405 for other methods", async () => {
    const port = await serve();
    expect((await request(port, { headers: { "Content-Type": "application/json" }, body: "{nope" })).status).toBe(400);
    expect((await request(port, { ...json({}), path: "/v1/traces" })).status).toBe(404);
    expect((await request(port, { method: "GET" })).status).toBe(405);
  });

  it("answers 413 over 4 MiB, declared or streamed, and for a gzip body that expands past it", async () => {
    const port = await serve();
    const big = Buffer.alloc(MAX_BODY_BYTES + 1, 32);
    const declared = await request(port, { headers: { "Content-Type": "application/json", "Content-Length": String(big.length) }, body: big });
    expect([413, -1]).toContain(declared.status);
    const streamed = await request(port, { headers: { "Content-Type": "application/json" }, chunked: [big.subarray(0, 2_000_000), big.subarray(2_000_000)] });
    expect([413, -1]).toContain(streamed.status);
    const bomb = zlib.gzipSync(Buffer.alloc(MAX_BODY_BYTES + 10, 32));
    expect((await request(port, { headers: { "Content-Type": "application/json", "Content-Encoding": "gzip" }, body: bomb })).status).toBe(413);
    const gz = zlib.gzipSync(JSON.stringify({ resourceLogs: [] }));
    expect((await request(port, { headers: { "Content-Type": "application/json", "Content-Encoding": "gzip" }, body: gz })).status).toBe(200);
    expect((await request(port, { headers: { "Content-Type": "application/json", "Content-Encoding": "br" }, body: "{}" })).status).toBe(415);
    // Still serving after the refusals.
    expect((await request(port, json({}))).status).toBe(200);
  });

  it("binds 127.0.0.1 only and reports a taken port", async () => {
    const port = await serve();
    expect((receiver!.server.address() as { address: string }).address).toBe("127.0.0.1");
    await expect(startReceiver({ db, port })).rejects.toMatchObject({ code: "EADDRINUSE" });
  });
});

describe("C1 property: telemetry text never reaches the store", () => {
  it("holds for random extra attributes and any event name", () => {
    const key = fc.string({ minLength: 1, maxLength: 16 });
    const value = fc.oneof(fc.constant({ stringValue: `${CANARY} secret` }), fc.constant({ kvlistValue: { values: [{ key: "k", value: { stringValue: CANARY } }] } }), fc.constant({ arrayValue: { values: [{ stringValue: CANARY }] } }));
    const attr = fc.record({ key, value });
    const name = fc.constantFrom("api_request", "tool_result", "user_prompt", "claude_code.api_request", "claude_code.tool_result", CANARY);
    const rec = fc.record({ name, extra: fc.array(attr, { maxLength: 6 }), body: fc.constantFrom(CANARY, "claude_code.api_request") });
    fc.assert(
      fc.property(fc.array(rec, { minLength: 1, maxLength: 10 }), (recs) => {
        const body = {
          resourceLogs: [
            {
              resource: { attributes: [{ key: "user.email", value: { stringValue: `${CANARY}@x` } }] },
              scopeLogs: [
                {
                  logRecords: recs.map((r) => ({
                    body: { stringValue: r.body },
                    attributes: [
                      ...r.extra,
                      { key: "event.name", value: { stringValue: r.name } },
                      { key: "session.id", value: { stringValue: "s-c1" } },
                      { key: "tool_name", value: { stringValue: "Bash" } },
                      { key: "prompt", value: { stringValue: CANARY } },
                    ],
                  })),
                },
              ],
            },
          ],
        };
        storeTelemetry(db, parseLogs(body, 1).kept, [], 1);
        const rows = JSON.stringify(eventsFor(db, "s-c1", { startMs: 0, endMs: Number.POSITIVE_INFINITY }));
        expect(rows).not.toContain(CANARY);
      }),
      { numRuns: 150 }
    );
  });
});
