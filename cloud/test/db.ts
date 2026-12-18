import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite, type Transaction } from "@electric-sql/pglite";

const here = path.dirname(fileURLToPath(import.meta.url));
export const MIGRATIONS_DIR = path.join(here, "..", "supabase", "migrations");
export const SHIM_SQL = fs.readFileSync(path.join(here, "supabase-shim.sql"), "utf8");

/** The migration files in the order Supabase applies them (by timestamp prefix). */
export function migrationFiles(): string[] {
  return fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => /^\d{14}_[a-z0-9_]+\.sql$/.test(f))
    .sort()
    .map((f) => path.join(MIGRATIONS_DIR, f));
}

export type Role = "anon" | "authenticated" | "service_role";

export interface Claims {
  sub?: string;
  role?: Role;
  [key: string]: unknown;
}

/** A Postgres (WASM) with the Supabase shim and every migration applied. */
export async function createTestDb(): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(SHIM_SQL);
  for (const file of migrationFiles()) {
    await db.exec(fs.readFileSync(file, "utf8"));
  }
  return db;
}

/**
 * Runs `fn` the way PostgREST runs a request: inside a transaction, with the
 * JWT claims in `request.jwt.claims` and the role switched with SET LOCAL ROLE.
 */
export async function asRole<T>(
  db: PGlite,
  role: Role,
  claims: Claims | null,
  fn: (tx: Transaction) => Promise<T>
): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.query("select set_config('request.jwt.claims', $1, true)", [
      JSON.stringify({ role, ...(claims ?? {}) }),
    ]);
    await tx.exec(`set local role ${role}`);
    return fn(tx);
  });
}

/** Creates an auth user (what a magic-link sign-in does) and returns its id. */
export async function createUser(db: PGlite, email: string): Promise<string> {
  const res = await db.query<{ id: string }>("insert into auth.users (email) values ($1) returning id", [email]);
  return res.rows[0]!.id;
}

/** Calls an RPC as the service role and returns its JSON result. */
export async function serviceRpc<T = unknown>(db: PGlite, sql: string, params: unknown[] = []): Promise<T> {
  return asRole(db, "service_role", null, async (tx) => {
    const res = await tx.query<{ r: T }>(sql, params);
    return res.rows[0]!.r;
  });
}
