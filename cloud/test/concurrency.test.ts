/**
 * ADR-0009 under real concurrency: separate connections to a real Postgres,
 * each holding an open transaction, released together.
 */
import fs from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { migrationFiles, SHIM_SQL } from "./db.js";
import { startPostgres, type RealPostgres } from "./realPostgres.js";

let server: RealPostgres;
let pool: pg.Pool;

const CONNECTIONS = 24;

beforeAll(async () => {
  server = await startPostgres();
  pool = server.pool(CONNECTIONS + 2);
  await pool.query(SHIM_SQL);
  for (const file of migrationFiles()) await pool.query(fs.readFileSync(file, "utf8"));
  await pool.query("select public.admin_create_org('race', 'Race')");
});

afterAll(async () => {
  await server?.stop();
});

async function createKey(capacity: number, refill: number): Promise<string> {
  const res = await pool.query<{ r: { id: string } }>("select public.create_api_key('race', 'k', $1, $2) as r", [capacity, refill]);
  return res.rows[0]!.r.id;
}

/**
 * Runs `sql` on `n` connections at once as the service role: every client
 * opens its transaction first, then all statements are sent together.
 */
async function together<T>(n: number, sql: (i: number) => [string, unknown[]]): Promise<T[]> {
  const clients = await Promise.all(Array.from({ length: n }, () => pool.connect()));
  try {
    await Promise.all(clients.map((c) => c.query("begin; set local role service_role")));
    const results = await Promise.all(
      clients.map(async (c, i) => {
        const [text, params] = sql(i);
        const res = await c.query(text, params);
        await c.query("commit");
        return res.rows[0] as T;
      })
    );
    return results;
  } finally {
    for (const c of clients) c.release();
  }
}

const sessions = (ids: string[], hash = "e") =>
  JSON.stringify(ids.map((id) => ({ id, started_at: "2026-12-01T00:00:00Z", content_hash: hash.repeat(64) })));

describe("idempotency under concurrency", () => {
  it(`${CONNECTIONS} simultaneous retries of one batch write once and all get the same answer`, async () => {
    const key = await createKey(1000, 100);
    const ids = Array.from({ length: 50 }, (_, i) => `same-${i}`);
    const results = await together<{ r: { status: number; replayed: boolean; body: unknown } }>(CONNECTIONS, () => [
      "select public.ingest_batch($1, 'race-batch-0001', $2, $3::jsonb) as r",
      [key, "a".repeat(64), sessions(ids)],
    ]);
    expect(results.every((x) => x.r.status === 200)).toBe(true);
    expect(results.filter((x) => !x.r.replayed)).toHaveLength(1);
    const bodies = new Set(results.map((x) => JSON.stringify(x.r.body)));
    expect([...bodies]).toEqual([JSON.stringify({ accepted: 50, rejected: [], unchanged: 0 })]);

    const receipts = await pool.query("select count(*)::int as n from public.ingest_receipts where idempotency_key = 'race-batch-0001'");
    expect(receipts.rows[0].n).toBe(1);
    const rows = await pool.query("select count(*)::int as n from public.cloud_sessions where id like 'same-%'");
    expect(rows.rows[0].n).toBe(50);
  });

  it("overlapping batches under different keys insert each session exactly once", async () => {
    const key = await createKey(1000, 100);
    const ids = Array.from({ length: 30 }, (_, i) => `overlap-${i}`);
    const results = await together<{ r: { status: number; body: { accepted: number; unchanged: number } } }>(
      CONNECTIONS,
      (i) => [
        "select public.ingest_batch($1, $2, $3, $4::jsonb) as r",
        // Each request carries a rotated window of 20 of the 30 sessions.
        [key, `overlap-${String(i).padStart(4, "0")}`, "b".repeat(64), sessions(ids.slice(i % 11, (i % 11) + 20), "f")],
      ]
    );
    expect(results.every((x) => x.r.status === 200)).toBe(true);
    const accepted = results.reduce((sum, x) => sum + x.r.body.accepted, 0);
    const unchanged = results.reduce((sum, x) => sum + x.r.body.unchanged, 0);
    const rows = await pool.query("select count(*)::int as n from public.cloud_sessions where id like 'overlap-%'");
    expect(rows.rows[0].n).toBe(30);
    expect(accepted).toBe(30);
    expect(accepted + unchanged).toBe(CONNECTIONS * 20);
  });
});

describe("rate limiting under concurrency", () => {
  it("hands out exactly the bucket's capacity to simultaneous callers", async () => {
    const key = await createKey(10, 0.0001);
    const results = await together<{ allowed: boolean }>(CONNECTIONS, () => [
      "select * from public.consume_rate_limit($1, 10, 0.0001, 1)",
      [key],
    ]);
    expect(results.filter((r) => r.allowed)).toHaveLength(10);
  });

  it("caps ingest requests per key the same way", async () => {
    const key = await createKey(5, 0.0001);
    const results = await together<{ r: { status: number } }>(CONNECTIONS, (i) => [
      "select public.ingest_batch($1, $2, $3, $4::jsonb) as r",
      [key, `rl-race-${String(i).padStart(4, "0")}`, "c".repeat(64), sessions([`rl-${i}`])],
    ]);
    const statuses = results.map((x) => x.r.status);
    expect(statuses.filter((s) => s === 200)).toHaveLength(5);
    expect(statuses.filter((s) => s === 429)).toHaveLength(CONNECTIONS - 5);
  });
});
