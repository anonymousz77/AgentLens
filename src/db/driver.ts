/**
 * SQLite driver boundary (ADR-0013).
 *
 * Skry uses Node's built-in `node:sqlite` so the package has no native
 * dependency to compile or download at install time. Everything that touches
 * the driver goes through this module, so a future driver change stays local.
 */
import { createRequire } from "node:module";
import type { DatabaseSync, SQLInputValue, StatementSync } from "node:sqlite";

export type Db = DatabaseSync;
export type Statement = StatementSync;
export type SqlValue = SQLInputValue;

export interface OpenOptions {
  readOnly?: boolean;
}

type SqliteModule = typeof import("node:sqlite");

let sqlite: SqliteModule | null = null;

/**
 * Loads `node:sqlite` once. On Node 22/24 the module still emits an
 * ExperimentalWarning on first load (it is marked stable in Node 26); that one
 * warning is filtered so it does not appear in every CLI invocation or hook.
 * All other warnings pass through untouched.
 */
export function loadSqlite(): SqliteModule {
  if (sqlite !== null) return sqlite;
  const original = process.emitWarning;
  process.emitWarning = function filtered(
    this: NodeJS.Process,
    warning: string | Error,
    ...rest: unknown[]
  ): void {
    if (isSqliteExperimentalWarning(warning, rest)) return;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (original as (...a: any[]) => void).call(this, warning, ...rest);
  } as typeof process.emitWarning;
  try {
    const require = createRequire(import.meta.url);
    sqlite = require("node:sqlite") as SqliteModule;
  } finally {
    process.emitWarning = original;
  }
  return sqlite;
}

export function isSqliteExperimentalWarning(
  warning: string | Error,
  rest: unknown[]
): boolean {
  const message = typeof warning === "string" ? warning : warning.message;
  const type =
    typeof rest[0] === "string"
      ? rest[0]
      : typeof rest[0] === "object" && rest[0] !== null && "type" in rest[0]
        ? String((rest[0] as { type?: unknown }).type)
        : warning instanceof Error
          ? warning.name
          : "";
  return type === "ExperimentalWarning" && /sqlite/i.test(message);
}

/** Opens a database file with Skry's connection settings. */
export function openSqlite(file: string, opts: OpenOptions = {}): Db {
  const { DatabaseSync } = loadSqlite();
  const db = new DatabaseSync(file, {
    readOnly: opts.readOnly ?? false,
    enableForeignKeyConstraints: true,
  });
  db.exec("PRAGMA busy_timeout = 5000");
  if (!opts.readOnly) db.exec("PRAGMA journal_mode = WAL");
  return db;
}

/**
 * Runs `fn` inside a transaction: commits on success, rolls back and rethrows
 * on failure. Nested calls join the outer transaction.
 */
export function transaction<T>(db: Db, fn: () => T): T {
  // `DatabaseSync#isTransaction` only exists from Node 22.16, so nesting is
  // tracked here to support the whole 22.13+ range.
  const depth = txDepth.get(db) ?? 0;
  if (depth > 0) {
    txDepth.set(db, depth + 1);
    try {
      return fn();
    } finally {
      txDepth.set(db, depth);
    }
  }
  db.exec("BEGIN IMMEDIATE");
  txDepth.set(db, 1);
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  } finally {
    txDepth.delete(db);
  }
}

const txDepth = new WeakMap<Db, number>();
