import { createHash } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { createClient } from "@supabase/supabase-js";
import { runAdmin, type Rpc } from "../src/admin.js";
import { createTestDb, createUser } from "./db.js";
import { createFakePostgrest, PUBLISHABLE_KEY, SECRET_KEY, TEST_URL } from "./postgrest.js";
import type { PGlite } from "@electric-sql/pglite";

let db: PGlite;
let rpc: Rpc;
let anonRpc: Rpc;

const rpcFor = (key: string, fetchFn: typeof fetch): Rpc => {
  const client = createClient(TEST_URL, key, { auth: { persistSession: false }, global: { fetch: fetchFn } });
  return async (fn, args) => {
    const { data, error } = await client.rpc(fn, args);
    if (error) throw new Error(error.message);
    return data;
  };
};

beforeAll(async () => {
  db = await createTestDb();
  const fake = createFakePostgrest(db);
  rpc = rpcFor(SECRET_KEY, fake.fetch);
  anonRpc = rpcFor(PUBLISHABLE_KEY, fake.fetch);
});

async function admin(args: string[], via: Rpc = rpc): Promise<string> {
  const lines: string[] = [];
  await runAdmin(args, via, (l) => lines.push(l));
  return lines.join("\n");
}

describe("admin commands", () => {
  it("creates an org and a key, printing the key once and storing only its hash", async () => {
    expect(await admin(["create-org", "acme", "--name", "Acme Inc", "--retention-days", "30"])).toContain('"retention_days": 30');
    const out = await admin(["create-key", "acme", "--name", "ci", "--rate-capacity", "120", "--rate-refill", "2"]);
    const key = /skry_([0-9a-f]{12})_([0-9a-f]{64})/.exec(out)!;
    expect(out).toContain("Shown once");
    const row = await db.query<{ h: string; rate_capacity: number; rate_refill_per_sec: number }>(
      "select encode(secret_hash, 'hex') as h, rate_capacity, rate_refill_per_sec from public.api_keys where prefix = $1",
      [key[1]]
    );
    expect(row.rows[0]).toEqual({ h: createHash("sha256").update(key[2]!).digest("hex"), rate_capacity: 120, rate_refill_per_sec: 2 });

    expect(await admin(["revoke-key", key[1]!])).toBe(`Revoked ${key[1]}.`);
    expect(await admin(["revoke-key", key[1]!])).toBe(`No active key with prefix ${key[1]}.`);
  });

  it("adds a member who has signed in, and refuses one who has not", async () => {
    await createUser(db, "dev@acme.test");
    expect(await admin(["add-member", "acme", "DEV@acme.test", "--role", "admin"])).toContain('"role": "admin"');
    await expect(admin(["add-member", "acme", "ghost@acme.test"])).rejects.toThrow(/signed in/);
  });

  it("validates arguments before calling the database", async () => {
    await expect(admin(["create-org", "Bad Slug", "--name", "x"])).rejects.toThrow(/slug/);
    await expect(admin(["create-key", "acme"])).rejects.toThrow(/--name/);
    await expect(admin(["create-key", "acme", "--name", "x", "--rate-refill", "0"])).rejects.toThrow(/positive/);
    await expect(admin(["add-member", "acme", "x@y.z", "--role", "root"])).rejects.toThrow(/--role/);
    await expect(admin(["frobnicate"])).rejects.toThrow(/Usage/);
  });

  it("cannot be used with the publishable key", async () => {
    await expect(admin(["create-org", "evil", "--name", "Evil"], anonRpc)).rejects.toThrow(/permission denied/);
  });
});
