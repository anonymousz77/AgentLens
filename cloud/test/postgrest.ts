/**
 * A stand-in for Supabase's API gateway + PostgREST, enough for RPC calls:
 * it lets the real supabase-js client and the real SQL functions meet in
 * tests. Like PostgREST, it maps the request to a role (secret key →
 * service_role, publishable key → anon, a user access token → authenticated
 * with its claims), then runs the function in a transaction with
 * `request.jwt.claims` set and `SET LOCAL ROLE`, so RLS and grants apply.
 *
 * User tokens are unsigned test tokens: `test.<base64url claims>.valid`; any
 * other signature is answered like an invalid JWT (PGRST301).
 */
import type { PGlite } from "@electric-sql/pglite";
import { asRole, type Role } from "./db.js";

export const TEST_URL = "http://supabase.test";
export const SECRET_KEY = "sb_secret_test_only_not_a_real_key";
export const PUBLISHABLE_KEY = "sb_publishable_test_only_not_a_real_key";

export function userToken(sub: string, extra: Record<string, unknown> = {}, signature = "valid"): string {
  const claims = { sub, role: "authenticated", aud: "authenticated", ...extra };
  return `test.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.${signature}`;
}

interface FnSignature {
  names: string[];
  types: string[];
}

function pgError(status: number, code: string, message: string): Response {
  return new Response(JSON.stringify({ code, message, details: null, hint: null }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

export interface FakePostgrest {
  fetch: typeof fetch;
  /** RPC calls seen, for assertions about which credential was used. */
  calls: Array<{ fn: string; role: Role }>;
}

export function createFakePostgrest(db: PGlite): FakePostgrest {
  const signatures = new Map<string, FnSignature>();
  const calls: FakePostgrest["calls"] = [];

  async function signature(fn: string): Promise<FnSignature | null> {
    const hit = signatures.get(fn);
    if (hit) return hit;
    const res = await db.query<{ names: string[] | null; types: string[] }>(
      `select p.proargnames as names,
              array(select format_type(t, null) from unnest(p.proargtypes) t) as types
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname = $1`,
      [fn]
    );
    const row = res.rows[0];
    if (!row) return null;
    const sig = { names: row.names ?? [], types: row.types };
    signatures.set(fn, sig);
    return sig;
  }

  const fakeFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const m = /^\/rest\/v1\/rpc\/([a-z_][a-z0-9_]*)$/.exec(url.pathname);
    if (!m || request.method !== "POST") return pgError(404, "PGRST125", "not an RPC call");
    const fn = m[1]!;

    const apikey = request.headers.get("apikey");
    const bearer = /^Bearer (.+)$/.exec(request.headers.get("authorization") ?? "")?.[1] ?? null;
    let role: Role;
    let claims: Record<string, unknown> | null = null;
    if (apikey === SECRET_KEY) role = "service_role";
    else if (apikey === PUBLISHABLE_KEY) role = "anon";
    else return pgError(401, "PGRST301", "Invalid API key");

    if (bearer !== null && bearer !== apikey) {
      const parts = bearer.split(".");
      if (parts.length !== 3 || parts[0] !== "test" || parts[2] !== "valid") {
        return pgError(401, "PGRST301", "JWT could not be decoded");
      }
      claims = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as Record<string, unknown>;
      role = claims["role"] === "authenticated" ? "authenticated" : "anon";
    }

    const sig = await signature(fn);
    if (!sig) return pgError(404, "PGRST202", `Could not find the function public.${fn}`);
    const args = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const names = Object.keys(args);
    const params: unknown[] = [];
    const placeholders = names.map((name, i) => {
      const at = sig.names.indexOf(name);
      if (at < 0) throw new Error(`unknown argument ${name} for ${fn}`);
      const value = args[name];
      params.push(value !== null && typeof value === "object" ? JSON.stringify(value) : value);
      return `${name} => $${i + 1}::${sig.types[at]}`;
    });

    calls.push({ fn, role });
    try {
      const result = await asRole(db, role, claims, async (tx) => {
        const res = await tx.query<{ r: unknown }>(`select public.${fn}(${placeholders.join(", ")}) as r`, params);
        return res.rows[0]?.r ?? null;
      });
      return new Response(JSON.stringify(result), { status: 200, headers: { "Content-Type": "application/json" } });
    } catch (err) {
      const e = err as { code?: string; message?: string };
      // PostgREST: insufficient_privilege is 401 for anon, 403 otherwise.
      if (e.code === "42501") return pgError(role === "anon" ? 401 : 403, e.code, e.message ?? "permission denied");
      if (e.code === "P0002") return pgError(404, e.code, e.message ?? "not found");
      return pgError(400, e.code ?? "XX000", e.message ?? "error");
    }
  };

  return { fetch: fakeFetch as typeof fetch, calls };
}
