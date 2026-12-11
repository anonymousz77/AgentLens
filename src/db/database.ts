import path from "node:path";
import fs from "node:fs";
import { openSqlite, transaction, type Db } from "./driver";
import { migrateLegacyDataDir } from "./legacy";
import { SCHEMA_SQL, SCHEMA_VERSION } from "./schema";

export const SKRY_DIR = ".skry";
export const DB_FILENAME = "skry.db";

/**
 * Returns the path to the .skry data directory for a given repo root.
 */
export function skryDir(repoRoot: string): string {
  return path.join(repoRoot, SKRY_DIR);
}

/**
 * Returns the path to the SQLite database file for a given repo root.
 */
export function dbPath(repoRoot: string): string {
  return path.join(skryDir(repoRoot), DB_FILENAME);
}

/**
 * Opens (creating if needed) the Skry database for a repo root,
 * applies the schema idempotently, and records the schema version.
 *
 * Safe to call repeatedly — uses CREATE TABLE IF NOT EXISTS throughout.
 */
export function openDatabase(repoRoot: string): Db {
  migrateLegacyDataDir(repoRoot);
  const dir = skryDir(repoRoot);
  fs.mkdirSync(dir, { recursive: true });

  const db = openSqlite(dbPath(repoRoot));
  try {
    // Schema + migrations apply atomically: a crash mid-migration leaves the
    // previous version intact rather than a half-migrated database.
    transaction(db, () => applySchema(db));
  } catch (err) {
    db.close();
    throw err;
  }
  return db;
}

/** Opens the existing database read-only (dashboard API, compare). */
export function openReadonlyDatabase(repoRoot: string): Db {
  return openSqlite(dbPath(repoRoot), { readOnly: true });
}

/**
 * Brings any database up to SCHEMA_VERSION. Every step checks the actual table
 * shape instead of trusting the stored version number, so it is idempotent and
 * safe on databases whose `schema_version` row is missing or stale.
 */
function applySchema(db: Db): void {
  // Base schema (CREATE TABLE IF NOT EXISTS throughout).
  db.exec(SCHEMA_SQL);

  // v2: checks.phase
  if (!hasColumn(db, "checks", "phase")) {
    db.exec(
      "ALTER TABLE checks ADD COLUMN phase TEXT NOT NULL DEFAULT 'final' " +
        "CHECK (phase IN ('baseline','final'))"
    );
  }
  // v3: sessions.task, sessions.cost_estimated (pre-v3 costs were estimates)
  if (!hasColumn(db, "sessions", "task")) {
    db.exec("ALTER TABLE sessions ADD COLUMN task TEXT");
  }
  if (!hasColumn(db, "sessions", "cost_estimated")) {
    db.exec("ALTER TABLE sessions ADD COLUMN cost_estimated INTEGER NOT NULL DEFAULT 1");
  }

  db.prepare(
    "INSERT INTO meta (key, value) VALUES ('schema_version', ?) " +
      "ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  ).run(String(SCHEMA_VERSION));
}

function hasColumn(db: Db, table: string, column: string): boolean {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return cols.some((c) => c.name === column);
}

/**
 * Returns true if a repo root already has an initialized Skry database
 * (migrating an AgentLens-era `.agentlens/` directory first, if present).
 */
export function isInitialized(repoRoot: string): boolean {
  migrateLegacyDataDir(repoRoot);
  return fs.existsSync(dbPath(repoRoot));
}
