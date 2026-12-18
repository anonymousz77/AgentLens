/**
 * Sentry wiring: inert without a DSN; with one, events reach the configured
 * endpoint carrying the error and tags but nothing personal. The "Sentry"
 * here is a local HTTP server that records envelopes.
 */
import http from "node:http";
import { gunzipSync } from "node:zlib";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMonitor, scrubEvent, sentryOptions } from "../src/sentry.js";

describe("without SENTRY_DSN", () => {
  it("is a no-op that still runs the wrapped work", async () => {
    const monitor = createMonitor({});
    expect(monitor.enabled).toBe(false);
    expect(await monitor.trace("x", async () => 42)).toBe(42);
    expect(() => monitor.captureException(new Error("ignored"), {})).not.toThrow();
    expect(createMonitor({ SENTRY_DSN: "  " }).enabled).toBe(false);
  });
});

describe("event scrubbing", () => {
  it("drops request, user and breadcrumbs and turns off default data collection", () => {
    const event = scrubEvent({ request: { headers: { authorization: "x" } }, user: { ip_address: "1.2.3.4" }, breadcrumbs: [], message: "m" });
    expect(event).toEqual({ message: "m" });
    const opts = sentryOptions({ SENTRY_DSN: "https://k@o1.ingest.sentry.io/1", SENTRY_TRACES_SAMPLE_RATE: "7" });
    expect(opts.tracesSampleRate).toBe(0.1);
    expect(opts.dataCollection).toMatchObject({ userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], urlQueryParams: false });
  });
});

describe("with SENTRY_DSN", () => {
  const envelopes: string[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks);
      envelopes.push((req.headers["content-encoding"] === "gzip" ? gunzipSync(raw) : raw).toString("utf8"));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
    });
  });
  let dsn = "";

  beforeAll(async () => {
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    dsn = `http://publickey@127.0.0.1:${(server.address() as AddressInfo).port}/1`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it("sends the error with its tags and no personal data", async () => {
    const monitor = createMonitor({ SENTRY_DSN: dsn, SENTRY_ENVIRONMENT: "test", SENTRY_TRACES_SAMPLE_RATE: "0" });
    expect(monitor.enabled).toBe(true);
    await monitor.trace("POST /api/v1/ingest", async () => {
      monitor.captureException(new Error("database unavailable"), { request_id: "req-123", route: "ingest" });
    });
    const deadline = Date.now() + 10_000;
    while (!envelopes.some((e) => e.includes("database unavailable")) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const event = envelopes.find((e) => e.includes("database unavailable"));
    expect(event).toBeDefined();
    expect(event).toContain("req-123");
    expect(event).toContain('"environment":"test"');
    expect(event).not.toMatch(/"ip_address"|"cookies"|"authorization"/i);
    expect(event).not.toMatch(/"request":/);
  });
});
