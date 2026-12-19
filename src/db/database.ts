import path from "node:path";
import fs from "node:fs";
import { openSqlite, transaction, type Db } from "./driver";
import { dataDir } from "./paths";
import { SCHEMA_SQL, SCHEMA_VERSION, V5_INDEX_SQL, V5_SESSION_COLUMNS } from "./schema";

export { DB_FILENAME, SKRY_DIR } from "./paths";

/**
 * Returns the path to the data directory for a given repo root (normally
 * `.skry/`; see ./paths.ts for the AgentLens migration).
 */
export function skryDir(repoRoot: string): string {
  return dataDir(repoRoot).dir;
}

/**
 * Returns the path to the SQLite database file for a given repo root.
 */
export function dbPath(repoRoot: string): string {
  return dataDir(repoRoot).dbFile;
}

/**
 * Opens (creating if needed) the Skry database for a repo root,
 * applies the schema idempotently, and records the schema version.
 *
 * Safe to call repeatedly — uses CREATE TABLE IF NOT EXISTS throughout.
 */
export function openDatabase(repoRoot: string): Db {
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

  // v4: checks.cached (result served by the check cache, ADR-0006)
  if (!hasColumn(db, "checks", "cached")) {
    db.exec("ALTER TABLE checks ADD COLUMN cached INTEGER NOT NULL DEFAULT 0");
  }

  // v5: session capture (docs/designs/capture.md §8). New tables come from
  // SCHEMA_SQL; columns of existing tables are added here.
  for (const [name, type] of V5_SESSION_COLUMNS) {
    if (!hasColumn(db, "sessions", name)) db.exec(`ALTER TABLE sessions ADD COLUMN ${name} ${type}`);
  }
  if (!hasColumn(db, "checks", "timed_out")) {
    db.exec("ALTER TABLE checks ADD COLUMN timed_out INTEGER NOT NULL DEFAULT 0");
  }
  if (!hasColumn(db, "checks", "start_failed")) {
    db.exec("ALTER TABLE checks ADD COLUMN start_failed INTEGER NOT NULL DEFAULT 0");
  }
  db.exec(V5_INDEX_SQL);

  // v6: checks.unparsed (test output no parser recognised: missing data) and
  // checks.exit_code (NULL on older rows: unknown)
  if (!hasColumn(db, "checks", "unparsed")) {
    db.exec("ALTER TABLE checks ADD COLUMN unparsed INTEGER NOT NULL DEFAULT 0");
  }
  if (!hasColumn(db, "checks", "exit_code")) {
    db.exec("ALTER TABLE checks ADD COLUMN exit_code INTEGER");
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
 * (migrating an Skry-era `.skry/` directory first, if present).
 */
export function isInitialized(repoRoot: string): boolean {
  return fs.existsSync(dbPath(repoRoot));
}
