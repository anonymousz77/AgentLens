/** The write-path SQL functions on their own: token bucket, receipts, retention. */
import { beforeEach, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { asRole, createTestDb, serviceRpc } from "./db.js";

let db: PGlite;
let key: { id: string };

beforeEach(async () => {
  db = await createTestDb();
  await serviceRpc(db, "select public.admin_create_org('acme', 'Acme', 30) as r");
  await serviceRpc(db, "select public.admin_create_org('long', 'Long retention', 365) as r");
  key = await serviceRpc(db, "select public.create_api_key('acme', 'ci', 3, 2) as r");
});

async function consume(capacity = 3, refill = 2, cost = 1) {
  const res = await db.query<{ allowed: boolean; remaining: number; retry_after_ms: number }>(
    "select * from public.consume_rate_limit($1, $2, $3, $4)",
    [key.id, capacity, refill, cost]
  );
  return res.rows[0]!;
}

const session = (id: string, startedAt: string, hash = "c".repeat(64)) => ({
  id,
  started_at: startedAt,
  content_hash: hash,
});

describe("consume_rate_limit", () => {
  it("starts full, empties, and says how long to wait", async () => {
    expect((await consume()).allowed).toBe(true);
    expect((await consume()).allowed).toBe(true);
    const third = await consume();
    expect(third.allowed).toBe(true);
    expect(third.remaining).toBeLessThan(0.1);
    const fourth = await consume();
    expect(fourth.allowed).toBe(false);
    // One token at 2 tokens/s is at most 500 ms away.
    expect(fourth.retry_after_ms).toBeGreaterThan(0);
    expect(fourth.retry_after_ms).toBeLessThanOrEqual(500);
  });

  it("refills by elapsed time, never above capacity", async () => {
    for (let i = 0; i < 3; i++) await consume();
    expect((await consume()).allowed).toBe(false);
    await db.query("update public.rate_limit_buckets set updated_at = updated_at - interval '1 hour'");
    const after = await consume();
    expect(after.allowed).toBe(true);
    expect(after.remaining).toBeCloseTo(2, 5);
  });

  it("refuses a cost larger than the bucket and rejects bad parameters", async () => {
    expect((await consume(3, 2, 5)).allowed).toBe(false);
    await expect(consume(0, 1, 1)).rejects.toThrow(/invalid rate limit/);
    await expect(consume(3, 0, 1)).rejects.toThrow(/invalid rate limit/);
  });
});

describe("ingest_batch", () => {
  const call = (idem: string, hash: string, sessions: unknown[]) =>
    serviceRpc<{ status: number; body?: { accepted: number; unchanged: number }; replayed?: boolean; error?: string }>(
      db,
      "select public.ingest_batch($1, $2, $3, $4::jsonb) as r",
      [key.id, idem, hash, JSON.stringify(sessions)]
    );

  it("stores one receipt per key and replays it", async () => {
    const first = await call("idem-0001", "a".repeat(64), [session("s1", "2026-12-01T00:00:00Z")]);
    expect(first).toMatchObject({ status: 200, replayed: false, body: { accepted: 1, unchanged: 0 } });
    const replay = await call("idem-0001", "a".repeat(64), [session("s1", "2026-12-01T00:00:00Z", "d".repeat(64))]);
    expect(replay).toMatchObject({ status: 200, replayed: true, body: { accepted: 1, unchanged: 0 } });
    // The replay wrote nothing: the stored hash is still the first one.
    const stored = await db.query<{ content_hash: string }>("select content_hash from public.cloud_sessions");
    expect(stored.rows[0]!.content_hash).toBe("c".repeat(64));
    expect((await db.query("select * from public.ingest_receipts")).rows).toHaveLength(1);
  });

  it("refuses a reused key with another body, a revoked key and an empty bucket", async () => {
    // Two tokens that refill too slowly to matter during the test.
    await db.query("update public.api_keys set rate_capacity = 2, rate_refill_per_sec = 0.0001");
    await call("idem-0002", "a".repeat(64), []);
    expect(await call("idem-0002", "b".repeat(64), [])).toMatchObject({ status: 422 });
    expect(await call("idem-0003", "a".repeat(64), [])).toMatchObject({ status: 429 });
    await db.query("update public.rate_limit_buckets set updated_at = updated_at - interval '1 hour'");
    await db.query("update public.api_keys set revoked_at = now()");
    expect(await call("idem-0004", "a".repeat(64), [])).toMatchObject({ status: 401 });
  });
});

describe("ingest_admit and ingest_write", () => {
  it("admits until the bucket is empty, then says how long to wait", async () => {
    const k = await serviceRpc<{ id: string }>(db, "select public.create_api_key('acme', 'admit', 2, 0.0001) as r");
    const admit = () => serviceRpc<{ status: number; retry_after_ms?: number }>(db, "select public.ingest_admit($1) as r", [k.id]);
    expect(await admit()).toEqual({ status: 200 });
    expect(await admit()).toEqual({ status: 200 });
    const refused = await admit();
    expect(refused).toMatchObject({ status: 429, error: "rate_limited" });
    expect(refused.retry_after_ms).toBeGreaterThan(0);
    const used = await db.query<{ last_used_at: string | null }>("select last_used_at from public.api_keys where id = $1", [k.id]);
    expect(used.rows[0]!.last_used_at).not.toBeNull();
  });

  it("refuses an unknown or revoked key at both steps, and writes nothing for it", async () => {
    const k = await serviceRpc<{ id: string }>(db, "select public.create_api_key('acme', 'revoked') as r");
    await db.query("update public.api_keys set revoked_at = now() where id = $1", [k.id]);
    for (const id of [k.id, "00000000-0000-0000-0000-000000000000"]) {
      expect(await serviceRpc(db, "select public.ingest_admit($1) as r", [id])).toMatchObject({ status: 401 });
      expect(
        await serviceRpc(db, "select public.ingest_write($1, 'rev-0001', $2, $3::jsonb) as r", [
          id, "a".repeat(64), JSON.stringify([session("rev-1", "2026-12-01T00:00:00Z")]),
        ])
      ).toMatchObject({ status: 401 });
    }
    const rows = await db.query("select 1 from public.cloud_sessions where id = 'rev-1'");
    expect(rows.rows).toHaveLength(0);
  });

  it("are not callable by anon or authenticated", async () => {
    for (const role of ["anon", "authenticated"] as const) {
      for (const sql of [
        "select public.ingest_admit(gen_random_uuid())",
        "select public.ingest_write(gen_random_uuid(), 'x-12345678', repeat('0', 64), '[]'::jsonb)",
      ]) {
        const code = await asRole(db, role, null, (tx) => tx.query(sql)).then(() => "allowed", (e: { code?: string }) => e.code);
        expect(`${role} ${sql}: ${code}`).toBe(`${role} ${sql}: 42501`);
      }
    }
  });
});

describe("skry_retention", () => {
  it("deletes sessions past each org's retention, old receipts and idle buckets", async () => {
    const longKey = await serviceRpc<{ id: string }>(db, "select public.create_api_key('long', 'ci') as r");
    const now = Date.now();
    const daysAgo = (d: number) => new Date(now - d * 86_400_000).toISOString();
    await serviceRpc(db, "select public.ingest_batch($1, 'ret-0001', $2, $3::jsonb) as r", [
      key.id,
      "a".repeat(64),
      JSON.stringify([session("new", daysAgo(1)), session("old", daysAgo(45))]),
    ]);
    await serviceRpc(db, "select public.ingest_batch($1, 'ret-0002', $2, $3::jsonb) as r", [
      longKey.id,
      "a".repeat(64),
      JSON.stringify([session("kept", daysAgo(45)), session("ancient", daysAgo(400))]),
    ]);
    await db.query("update public.ingest_receipts set created_at = now() - interval '8 days' where idempotency_key = 'ret-0001'");
    await db.query("update public.rate_limit_buckets set updated_at = now() - interval '2 days' where key_id = $1", [key.id]);

    const result = await serviceRpc(db, "select public.skry_retention() as r");
    expect(result).toEqual({ sessions: 2, receipts: 1, buckets: 1 });
    const left = await db.query<{ id: string }>("select id from public.cloud_sessions order by id");
    expect(left.rows.map((r) => r.id)).toEqual(["kept", "new"]);
  });

  it("is scheduled only where pg_cron exists, and the migration still applies without it", async () => {
    const ext = await db.query("select 1 from pg_extension where extname = 'pg_cron'");
    expect(ext.rows).toHaveLength(0);
    // createTestDb applied every migration, including the cron one, without error.
    const fn = await db.query("select 1 from pg_proc where proname = 'skry_retention'");
    expect(fn.rows).toHaveLength(1);
  });
});

describe("org_stats coverage", () => {
  it("uses the final coverage check, else the coverage a final test run reported, as the CLI does", async () => {
    const check = (kind: string, phase: string, coverage_pct: number | null) => ({
      kind, phase, passed: 1, failed: 0, total: 1, coverage_pct, runtime_ms: 1, cached: false,
    });
    const rows = [
      { id: "both", started_at: "2026-12-01T00:00:00Z", content_hash: "1".repeat(64),
        checks: [check("test", "final", 70), check("coverage", "final", 81.5)] },
      { id: "test-only", started_at: "2026-12-02T00:00:00Z", content_hash: "2".repeat(64),
        checks: [check("test", "baseline", 60), check("test", "final", 64.2)] },
      { id: "none", started_at: "2026-12-03T00:00:00Z", content_hash: "3".repeat(64),
        checks: [check("test", "final", null)] },
    ];
    await serviceRpc(db, "select public.ingest_batch($1, 'cov-0001', $2, $3::jsonb) as r", [key.id, "e".repeat(64), JSON.stringify(rows)]);
    const stats = await serviceRpc<{ coverage_over_time: Array<{ coverage_pct: number | null }> }>(
      db, "select public.org_stats('acme') as r"
    );
    expect(stats.coverage_over_time.map((p) => p.coverage_pct)).toEqual([81.5, 64.2, null]);
  });
});
