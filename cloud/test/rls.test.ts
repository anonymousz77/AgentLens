/**
 * Row level security, grants and key storage, tested in SQL as each role
 * (DESIGN §10 T8, T10). Every statement runs the way PostgREST runs it:
 * claims in request.jwt.claims and SET LOCAL ROLE inside a transaction.
 */
import { createHash } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { ingest } from "../src/handlers.js";
import { asRole, serviceRpc, type Claims, type Role } from "./db.js";
import { createWorld, envelope, ingestRequest, summary, type World } from "./fixtures.js";

let w: World;

beforeAll(async () => {
  w = await createWorld();
  const demoKey = await serviceRpc<{ key: string }>(w.db, "select public.create_api_key('demo', 'seed') as r");
  for (const [key, id] of [
    [w.keyA.key, "a-1"],
    [w.keyB.key, "b-1"],
    [demoKey.key, "demo-1"],
  ] as const) {
    expect((await ingest(ingestRequest(key, envelope([summary(id)])), w.deps)).status).toBe(200);
  }
});

async function run(role: Role, claims: Claims | null, sql: string, params: unknown[] = []) {
  return asRole(w.db, role, claims, async (tx) => (await tx.query<Record<string, unknown>>(sql, params)).rows);
}

async function denied(role: Role, claims: Claims | null, sql: string, params: unknown[] = []): Promise<string> {
  try {
    await run(role, claims, sql, params);
  } catch (err) {
    return (err as { code?: string }).code ?? "error";
  }
  return "allowed";
}

const asAlice = () => ({ sub: w.alice.id });
const asBob = () => ({ sub: w.bob.id });
const asCarol = () => ({ sub: w.carol.id });

describe("RLS is on everywhere", () => {
  it("enables row level security on every table in public", async () => {
    const rows = await w.db.query<{ relname: string; relrowsecurity: boolean }>(
      `select c.relname, c.relrowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind = 'r' order by c.relname`
    );
    expect(rows.rows.map((r) => r.relname)).toEqual([
      "api_keys", "cloud_sessions", "ingest_receipts", "org_members", "orgs", "rate_limit_buckets",
    ]);
    expect(rows.rows.every((r) => r.relrowsecurity)).toBe(true);
  });

  it("serves no SECURITY DEFINER function from public to anon or authenticated (Supabase advisor 0028/0029)", async () => {
    // PostgREST exposes every function in public as /rest/v1/rpc/<name>. The
    // membership helpers live in `private`, which it does not serve.
    const rows = await w.db.query<{ proname: string }>(
      `select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.prosecdef
          and (has_function_privilege('anon', p.oid, 'execute')
               or has_function_privilege('authenticated', p.oid, 'execute'))
        order by p.proname`
    );
    expect(rows.rows.map((r) => r.proname)).toEqual([]);
    const helpers = await w.db.query<{ nspname: string; proname: string }>(
      `select n.nspname, p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where p.proname in ('skry_is_member', 'skry_can_read_org', 'skry_is_org_admin', 'skry_my_role')
        order by p.proname`
    );
    expect(helpers.rows).toEqual([
      { nspname: "private", proname: "skry_can_read_org" },
      { nspname: "private", proname: "skry_is_member" },
      { nspname: "private", proname: "skry_is_org_admin" },
      { nspname: "private", proname: "skry_my_role" },
    ]);
  });
});

describe("reading across orgs", () => {
  it("anon sees the public demo org and nothing else", async () => {
    expect((await run("anon", null, "select slug from public.orgs")).map((r) => r["slug"])).toEqual(["demo"]);
    expect((await run("anon", null, "select id from public.cloud_sessions")).map((r) => r["id"])).toEqual(["demo-1"]);
    expect(await denied("anon", null, "select * from public.org_members")).toBe("42501");
    expect(await denied("anon", null, "select id from public.api_keys")).toBe("42501");
  });

  it("a member of org A reads A and the demo, never B", async () => {
    const ids = (await run("authenticated", asAlice(), "select id from public.cloud_sessions order by id")).map((r) => r["id"]);
    expect(ids).toEqual(["a-1", "demo-1"]);
    const orgs = (await run("authenticated", asAlice(), "select slug from public.orgs order by slug")).map((r) => r["slug"]);
    expect(orgs).toEqual(["demo", "org-a"]);
    expect(await run("authenticated", asAlice(), "select * from public.cloud_sessions where org_id = $1", [w.orgB.id])).toEqual([]);
    expect(await run("authenticated", asAlice(), "select * from public.org_members where org_id = $1", [w.orgB.id])).toEqual([]);
  });

  it("a signed-in user in no org sees only the demo", async () => {
    const ids = (await run("authenticated", asCarol(), "select id from public.cloud_sessions")).map((r) => r["id"]);
    expect(ids).toEqual(["demo-1"]);
  });

  it("read functions return nothing for an org the caller cannot see", async () => {
    for (const sql of [
      "select public.org_session_page('org-b') as r",
      "select public.org_session('org-b', 'b-1') as r",
      "select public.org_stats('org-b') as r",
    ]) {
      expect((await run("authenticated", asAlice(), sql))[0]!["r"]).toBeNull();
      expect((await run("anon", null, sql))[0]!["r"]).toBeNull();
    }
    const page = (await run("authenticated", asBob(), "select public.org_session_page('org-b') as r"))[0]!["r"] as { total: number };
    expect(page.total).toBe(1);
  });

  it("a forged org_id claim changes nothing: membership comes from org_members", async () => {
    const ids = await run("authenticated", { sub: w.alice.id, org_id: w.orgB.id, role: "authenticated" },
      "select id from public.cloud_sessions where org_id = $1", [w.orgB.id]);
    expect(ids).toEqual([]);
  });
});

describe("writing across orgs", () => {
  const writes = (orgId: () => string) => [
    ["insert session", "insert into public.cloud_sessions (org_id, id, started_at, content_hash) values ($1, 'evil', now(), repeat('0', 64))", [orgId]],
    ["update sessions", "update public.cloud_sessions set score = 0 where org_id = $1", [orgId]],
    ["delete sessions", "delete from public.cloud_sessions where org_id = $1", [orgId]],
    ["join org", "insert into public.org_members (org_id, user_id, role) values ($1, auth.uid(), 'owner')", [orgId]],
    ["rename org", "update public.orgs set name = 'pwned' where id = $1", [orgId]],
    ["add key", "insert into public.api_keys (org_id, name, prefix, secret_hash) values ($1, 'evil', 'aaaaaaaaaaaa', sha256('x'))", [orgId]],
    ["write receipt", "insert into public.ingest_receipts (org_id, idempotency_key, request_hash) values ($1, 'evil-key', repeat('0', 64))", [orgId]],
  ] as const;

  it("a member of A can write to neither B nor A", async () => {
    for (const target of [() => w.orgB.id, () => w.orgA.id]) {
      for (const [name, sql, params] of writes(target)) {
        const code = await denied("authenticated", asAlice(), sql, params.map((p) => p()));
        expect(`${name}: ${code}`).toBe(`${name}: 42501`);
      }
    }
  });

  it("anon can write nothing", async () => {
    for (const [name, sql, params] of writes(() => w.demo.id)) {
      const code = await denied("anon", null, sql.replace("auth.uid()", "gen_random_uuid()"), params.map((p) => p()));
      expect(`${name}: ${code}`).toBe(`${name}: 42501`);
    }
  });

  it("rows survive the attempts", async () => {
    const ids = (await w.db.query<{ id: string }>("select id from public.cloud_sessions order by id")).rows.map((r) => r.id);
    expect(ids).toEqual(["a-1", "b-1", "demo-1"]);
    const names = (await w.db.query<{ name: string }>("select name from public.orgs order by name")).rows.map((r) => r.name);
    expect(names).not.toContain("pwned");
  });

  it("the write-path and admin functions are not executable by anon or authenticated", async () => {
    const calls = [
      `select public.api_key_for_prefix('${"0".repeat(12)}')`,
      "select * from public.consume_rate_limit(gen_random_uuid(), 10, 1, 1)",
      `select public.ingest_batch(gen_random_uuid(), 'k-12345678', repeat('0', 64), '[]'::jsonb)`,
      "select public.skry_retention()",
      "select public.admin_create_org('evil', 'Evil')",
      "select public.create_api_key('org-b', 'evil')",
      `select public.revoke_api_key('${w.keyB.prefix}')`,
      "select public.admin_add_member('org-b', 'alice@example.test', 'owner')",
    ];
    for (const sql of calls) {
      expect(`${sql}: ${await denied("anon", null, sql)}`).toBe(`${sql}: 42501`);
      expect(`${sql}: ${await denied("authenticated", asAlice(), sql)}`).toBe(`${sql}: 42501`);
    }
  });
});

describe("API keys at rest", () => {
  it("stores only the prefix and sha256 of the secret", async () => {
    const created = await serviceRpc<{ id: string; prefix: string; key: string }>(
      w.db, "select public.create_api_key('org-a', 'at-rest') as r"
    );
    const [, prefix, secret] = /^skry_([0-9a-f]{12})_([0-9a-f]{64})$/.exec(created.key)!;
    expect(prefix).toBe(created.prefix);

    const row = (await w.db.query<{ h: string }>("select encode(secret_hash, 'hex') as h from public.api_keys where id = $1", [created.id])).rows[0]!;
    expect(row.h).toBe(createHash("sha256").update(secret!).digest("hex"));

    // No column of any table, in any form, holds the secret.
    const dump = await w.db.query<{ t: string }>(
      `select string_agg(x::text, ' ') as t from (
         select to_jsonb(k) as x from public.api_keys k
         union all select to_jsonb(o) from public.orgs o
         union all select to_jsonb(s) from public.cloud_sessions s
         union all select to_jsonb(r) from public.ingest_receipts r) x`
    );
    expect(dump.rows[0]!.t).not.toContain(secret!);
    expect(dump.rows[0]!.t).not.toContain(secret!.slice(0, 16));
  });

  it("admins see their own org's key metadata but never the hash", async () => {
    const own = await run("authenticated", asBob(), "select prefix from public.api_keys");
    expect(own.map((r) => r["prefix"])).toEqual([w.keyB.prefix]);
    expect(await denied("authenticated", asBob(), "select secret_hash from public.api_keys")).toBe("42501");
    expect(await run("authenticated", asAlice(), "select prefix from public.api_keys")).toEqual([]);
  });

  it("keys are distinct and high entropy", async () => {
    const keys = new Set<string>();
    for (let i = 0; i < 20; i++) {
      keys.add((await serviceRpc<{ key: string }>(w.db, "select public.create_api_key('org-a', 'n') as r")).key);
    }
    expect(keys.size).toBe(20);
    for (const k of keys) expect(new Set(k.slice(18)).size).toBeGreaterThan(8);
  });
});
