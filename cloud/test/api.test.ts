import { beforeAll, describe, expect, it } from "vitest";
import { health, ingest, orgs, session, sessions, stats } from "../src/handlers.js";
import { MAX_BATCH, MAX_BODY_BYTES } from "../src/schema.js";
import type { CloudStore } from "../src/store.js";
import { serviceRpc } from "./db.js";
import { createWorld, envelope, getRequest, ingestRequest, summary, type World } from "./fixtures.js";
import { userToken } from "./postgrest.js";

let w: World;

/** The store with some methods replaced (prototype methods stay reachable). */
function withOverride(store: CloudStore, methods: Partial<CloudStore>): CloudStore {
  return Object.assign(Object.create(store) as CloudStore, methods);
}

beforeAll(async () => {
  w = await createWorld();
  const demoKey = await serviceRpc<{ key: string }>(w.db, "select public.create_api_key('demo', 'seed') as r");
  for (const [key, prefix] of [
    [w.keyA.key, "a"],
    [w.keyB.key, "b"],
    [demoKey.key, "demo"],
  ] as const) {
    const res = await ingest(
      ingestRequest(key, envelope([summary(`${prefix}-1`), summary(`${prefix}-2`, { score: 40, agent: "cursor" })])),
      w.deps
    );
    expect(res.status).toBe(200);
  }
});

describe("POST /api/v1/ingest", () => {
  it("accepts a batch, then reports the same batch as unchanged under a new key", async () => {
    const body = envelope([summary("x-1"), summary("x-2")]);
    const first = await ingest(ingestRequest(w.keyA.key, body, { "Idempotency-Key": "batch-x-0001" }), w.deps);
    expect(first.status).toBe(200);
    expect(first.headers.get("Idempotent-Replayed")).toBe("false");
    expect(first.headers.get("X-Request-Id")).toBeTruthy();
    expect(first.headers.get("Cache-Control")).toBe("no-store");
    expect(await first.json()).toEqual({ accepted: 2, unchanged: 0, rejected: [] });

    const again = await ingest(ingestRequest(w.keyA.key, body, { "Idempotency-Key": "batch-x-0002" }), w.deps);
    expect(await again.json()).toEqual({ accepted: 0, unchanged: 2, rejected: [] });
  });

  it("replays the stored response for a repeated Idempotency-Key without writing", async () => {
    const body = envelope([summary("r-1")]);
    const first = await ingest(ingestRequest(w.keyA.key, body, { "Idempotency-Key": "batch-r-0001" }), w.deps);
    const firstBody = await first.json();
    const replay = await ingest(ingestRequest(w.keyA.key, body, { "Idempotency-Key": "batch-r-0001" }), w.deps);
    expect(replay.status).toBe(200);
    expect(replay.headers.get("Idempotent-Replayed")).toBe("true");
    expect(await replay.json()).toEqual(firstBody);
  });

  it("refuses an Idempotency-Key reused for a different body", async () => {
    await ingest(ingestRequest(w.keyA.key, envelope([summary("k-1")]), { "Idempotency-Key": "batch-k-0001" }), w.deps);
    const res = await ingest(
      ingestRequest(w.keyA.key, envelope([summary("k-2")]), { "Idempotency-Key": "batch-k-0001" }),
      w.deps
    );
    expect(res.status).toBe(422);
    expect((await res.json()).error).toBe("idempotency_key_reused");
  });

  it("collapses identical bodies sent without an Idempotency-Key", async () => {
    const body = envelope([summary("n-1", { score: 11 })]);
    await ingest(ingestRequest(w.keyA.key, body), w.deps);
    const second = await ingest(ingestRequest(w.keyA.key, body), w.deps);
    expect(second.headers.get("Idempotent-Replayed")).toBe("true");
  });

  it("updates a session whose content changed", async () => {
    await ingest(ingestRequest(w.keyA.key, envelope([summary("u-1", { score: 50 })])), w.deps);
    const res = await ingest(ingestRequest(w.keyA.key, envelope([summary("u-1", { score: 75 })])), w.deps);
    expect(await res.json()).toEqual({ accepted: 1, unchanged: 0, rejected: [] });
    const detail = await session(getRequest("/api/v1/session?org=org-a&id=u-1", w.alice.token), w.deps);
    expect((await detail.json()).score).toBe(75);
  });

  it("rejects only the invalid sessions of a batch, unknown fields included", async () => {
    const withPatch = { ...summary("bad-1"), patch: "diff --git a/src/x.ts b/src/x.ts" };
    const res = await ingest(
      ingestRequest(w.keyA.key, envelope([summary("ok-1"), withPatch, summary("ok-1"), { id: 7 }])),
      w.deps
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.accepted).toBe(1);
    expect(body.rejected).toHaveLength(3);
    expect(body.rejected[0]).toMatchObject({ id: "bad-1" });
    expect(body.rejected[0].reason).toMatch(/patch/);
    expect(body.rejected[1]).toEqual({ id: "ok-1", reason: "duplicate id in this batch" });
    expect(body.rejected[2].id).toBeNull();
  });

  it("rejects out-of-range numbers and file-path-like ids", async () => {
    const res = await ingest(
      ingestRequest(w.keyA.key, envelope([summary("big", { score: 101 }), summary("src/secret.ts")])),
      w.deps
    );
    const body = await res.json();
    expect(body.accepted).toBe(0);
    expect(body.rejected.map((r: { id: string }) => r.id)).toEqual(["big", "src/secret.ts"]);
  });

  it("requires a well-formed API key", async () => {
    for (const auth of [null, "skry_nothex_123", `skry_${"0".repeat(12)}_${"0".repeat(64)}`]) {
      const res = await ingest(ingestRequest(auth, envelope([summary("auth-1")])), w.deps);
      expect(res.status).toBe(401);
      expect(res.headers.get("WWW-Authenticate")).toContain("Bearer");
    }
  });

  it("refuses a correct prefix with the wrong secret", async () => {
    const forged = `skry_${w.keyA.prefix}_${"f".repeat(64)}`;
    const res = await ingest(ingestRequest(forged, envelope([summary("auth-2")])), w.deps);
    expect(res.status).toBe(401);
  });

  it("refuses a revoked key", async () => {
    const k = await serviceRpc<{ key: string; prefix: string }>(w.db, "select public.create_api_key('org-a', 'temp') as r");
    expect(await serviceRpc(w.db, "select public.revoke_api_key($1) as r", [k.prefix])).toBe(true);
    const res = await ingest(ingestRequest(k.key, envelope([summary("rev-1")])), w.deps);
    expect(res.status).toBe(401);
  });

  it("checks content type, JSON, envelope and batch size", async () => {
    const wrongType = new Request("https://cloud.test/api/v1/ingest", {
      method: "POST",
      headers: { Authorization: `Bearer ${w.keyA.key}`, "Content-Type": "text/plain" },
      body: "{}",
    });
    expect((await ingest(wrongType, w.deps)).status).toBe(415);
    expect((await ingest(ingestRequest(w.keyA.key, "{not json"), w.deps)).status).toBe(400);
    expect((await ingest(ingestRequest(w.keyA.key, { schema_version: 2, sessions: [summary("v")] }), w.deps)).status).toBe(400);
    expect((await ingest(ingestRequest(w.keyA.key, { ...envelope([summary("v")]), extra: 1 }), w.deps)).status).toBe(400);
    const tooMany = envelope(Array.from({ length: MAX_BATCH + 1 }, (_, i) => summary(`m-${i}`)));
    const res = await ingest(ingestRequest(w.keyA.key, tooMany), w.deps);
    expect(res.status).toBe(400);
    expect((await res.json()).message).toMatch(/sessions/);
  });

  it("refuses bodies over the limit, declared or streamed", async () => {
    const big = JSON.stringify(envelope([summary("big", { task: "x".repeat(MAX_BODY_BYTES) })]));
    expect((await ingest(ingestRequest(w.keyA.key, big), w.deps)).status).toBe(413);
    const chunk = new TextEncoder().encode("x".repeat(64 * 1024));
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += chunk.byteLength;
        controller.enqueue(chunk);
        if (sent > MAX_BODY_BYTES * 4) controller.close();
      },
    });
    const streamed = new Request("https://cloud.test/api/v1/ingest", {
      method: "POST",
      headers: { Authorization: `Bearer ${w.keyA.key}`, "Content-Type": "application/json" },
      body: stream,
      duplex: "half",
    } as RequestInit);
    expect((await ingest(streamed, w.deps)).status).toBe(413);
    expect(sent).toBeLessThan(MAX_BODY_BYTES * 2);
  });

  it("answers 429 with Retry-After once the key's bucket is empty", async () => {
    const k = await serviceRpc<{ key: string }>(w.db, "select public.create_api_key('org-b', 'tiny', 2, 0.01) as r");
    const statuses: number[] = [];
    let retryAfter: string | null = null;
    for (let i = 0; i < 4; i++) {
      const res = await ingest(ingestRequest(k.key, envelope([summary(`rl-${i}`)])), w.deps);
      statuses.push(res.status);
      if (res.status === 429) retryAfter = res.headers.get("Retry-After");
    }
    expect(statuses).toEqual([200, 200, 429, 429]);
    expect(Number(retryAfter)).toBeGreaterThanOrEqual(1);
  });

  it("answers 405 to other methods and 503 when the database fails", async () => {
    const get = new Request("https://cloud.test/api/v1/ingest");
    const res = await ingest(get, w.deps);
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("POST");

    const broken = withOverride(w.store, { keyByPrefix: () => Promise.reject(new Error("connection refused")) });
    const errors: unknown[] = [];
    const down = await ingest(ingestRequest(w.keyA.key, envelope([summary("d-1")])), {
      store: broken,
      captureException: (e) => errors.push(e),
    });
    expect(down.status).toBe(503);
    expect(down.headers.get("Retry-After")).toBe("5");
    expect(errors).toHaveLength(1);
  });

  it("logs one structured line per request without keys or bodies", async () => {
    const before = w.logs.length;
    await ingest(ingestRequest(w.keyA.key, envelope([summary("log-1", { task: "secret task text" })])), w.deps);
    const entry = w.logs[before]!;
    expect(entry).toMatchObject({ route: "ingest", status: 200, org_id: w.orgA.id, batch: 1, accepted: 1 });
    const line = JSON.stringify(entry);
    expect(line).not.toContain(w.keyA.key.slice(18));
    expect(line).not.toContain("secret task text");
  });
});

describe("GET /api/v1/health", () => {
  it("reports database reachability", async () => {
    const ok = await health(getRequest("/api/v1/health"), w.deps);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true, db: "ok" });
    const broken = withOverride(w.store, { health: () => Promise.reject(new Error("down")) });
    const down = await health(getRequest("/api/v1/health"), { store: broken });
    expect(down.status).toBe(503);
  });
});

describe("read endpoints (RLS through the caller's token)", () => {
  it("shows anonymous callers the public demo org only", async () => {
    const list = await orgs(getRequest("/api/v1/orgs"), w.deps);
    expect((await list.json()).orgs.map((o: { slug: string }) => o.slug)).toEqual(["demo"]);
    const demoPage = await sessions(getRequest("/api/v1/sessions?org=demo"), w.deps);
    expect(demoPage.status).toBe(200);
    expect((await demoPage.json()).total).toBe(2);
    expect((await sessions(getRequest("/api/v1/sessions?org=org-a"), w.deps)).status).toBe(404);
    expect((await stats(getRequest("/api/v1/stats?org=org-a"), w.deps)).status).toBe(404);
  });

  it("shows a member their org and the demo, never another org", async () => {
    const list = await orgs(getRequest("/api/v1/orgs", w.alice.token), w.deps);
    const slugs = (await list.json()).orgs.map((o: { slug: string; role: string | null }) => `${o.slug}:${o.role}`);
    expect(slugs).toEqual(["org-a:member", "demo:null"]);

    const page = await sessions(getRequest("/api/v1/sessions?org=org-a&sort=score&dir=asc&limit=1", w.alice.token), w.deps);
    const body = await page.json();
    expect(body.limit).toBe(1);
    expect(body.sessions).toHaveLength(1);
    expect(body.sessions[0].score).toBeLessThanOrEqual(50);
    expect(Object.keys(body.sessions[0]).sort()).toEqual(
      ["agent_name", "cost_estimated", "ended_at", "files_changed", "id", "lines_added", "lines_removed",
        "regressions_count", "score", "started_at", "task"].sort()
    );

    expect((await sessions(getRequest("/api/v1/sessions?org=org-b", w.alice.token), w.deps)).status).toBe(404);
    expect((await session(getRequest("/api/v1/session?org=org-b&id=b-1", w.alice.token), w.deps)).status).toBe(404);
    expect((await stats(getRequest("/api/v1/stats?org=org-b", w.alice.token), w.deps)).status).toBe(404);
    expect((await sessions(getRequest("/api/v1/sessions?org=org-b", w.carol.token), w.deps)).status).toBe(404);
  });

  it("filters and returns stats and detail in the dashboard's shapes", async () => {
    const page = await sessions(getRequest("/api/v1/sessions?org=org-b&q=CURSOR", w.bob.token), w.deps);
    const body = await page.json();
    expect(body.matched).toBe(1);
    expect(body.sessions[0].agent_name).toBe("cursor");

    const st = await (await stats(getRequest("/api/v1/stats?org=org-b", w.bob.token), w.deps)).json();
    expect(st.sessions_count).toBeGreaterThanOrEqual(2);
    expect(st.coverage_over_time[0].coverage_pct).toBe(81.5);
    expect(typeof st.avg_score).toBe("number");

    const detail = await (await session(getRequest("/api/v1/session?org=org-b&id=b-1", w.bob.token), w.deps)).json();
    expect(detail.checks).toHaveLength(3);
    expect(detail.usage.cost_source).toBe("priced");
    expect(detail).not.toHaveProperty("content_hash");
  });

  it("rejects bad tokens, API keys used for reading, and bad parameters", async () => {
    const forged = userToken(w.alice.id, {}, "forged");
    expect((await sessions(getRequest("/api/v1/sessions?org=org-a", forged), w.deps)).status).toBe(401);
    expect((await sessions(getRequest("/api/v1/sessions?org=org-a", w.keyA.key), w.deps)).status).toBe(401);
    expect((await sessions(getRequest("/api/v1/sessions?org=Org_A", w.alice.token), w.deps)).status).toBe(400);
    expect((await session(getRequest("/api/v1/session?org=org-a&id=../x", w.alice.token), w.deps)).status).toBe(400);
    expect((await session(getRequest("/api/v1/session?org=org-a&id=missing", w.alice.token), w.deps)).status).toBe(404);
  });
});
