/**
 * One-time migration of AgentLens-era data (`.agentlens/agentlens.db`) to the
 * Skry layout (`.skry/skry.db`). See ADR-0002.
 *
 * Runs automatically from every database entry point, so users upgrading from
 * AgentLens keep their history without a manual step. Safe to call on every
 * command: it is a cheap `existsSync` when there is nothing to migrate.
 */
import fs from "node:fs";
import path from "node:path";
import { openSqlite } from "./driver";

export const LEGACY_DIR = ".agentlens";
export const LEGACY_DB_FILENAME = "agentlens.db";
const TARGET_DIR = ".skry";
const TARGET_DB_FILENAME = "skry.db";

export type MigrationStatus = "none" | "migrated" | "copied" | "conflict";

export interface MigrationResult {
  status: MigrationStatus;
}

export interface MigrationFs {
  renameSync: (from: fs.PathLike, to: fs.PathLike) => void;
}

type Log = (message: string) => void;

const defaultLog: Log = (message) => process.stderr.write(`${message}\n`);
const warnedConflicts = new Set<string>();

export function migrateLegacyDataDir(
  repoRoot: string,
  log: Log = defaultLog,
  io: MigrationFs = { renameSync: fs.renameSync }
): MigrationResult {
  const legacy = path.join(repoRoot, LEGACY_DIR);
  const target = path.join(repoRoot, TARGET_DIR);

  if (!fs.existsSync(legacy)) return { status: "none" };

  if (fs.existsSync(target)) {
    if (!warnedConflicts.has(repoRoot)) {
      warnedConflicts.add(repoRoot);
      log(
        `skry: both ${TARGET_DIR}/ and ${LEGACY_DIR}/ exist; using ${TARGET_DIR}/. ` +
          `Delete ${LEGACY_DIR}/ once you no longer need it.`
      );
    }
    return { status: "conflict" };
  }

  checkpoint(path.join(legacy, LEGACY_DB_FILENAME));

  let status: MigrationStatus = "migrated";
  try {
    io.renameSync(legacy, target);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" && fs.existsSync(target)) {
      // Another Skry process (e.g. a concurrent hook) migrated first.
      return { status: "none" };
    }
    // Cross-device or locked directory: copy, verify, keep the source.
    fs.cpSync(legacy, target, { recursive: true, errorOnExist: true });
    status = "copied";
  }

  for (const suffix of ["", "-wal", "-shm"]) {
    const from = path.join(target, LEGACY_DB_FILENAME + suffix);
    if (fs.existsSync(from)) {
      io.renameSync(from, path.join(target, TARGET_DB_FILENAME + suffix));
    }
  }

  const dbFile = path.join(target, TARGET_DB_FILENAME);
  if (fs.existsSync(dbFile)) recordMigration(dbFile, status === "copied");

  log(
    status === "migrated"
      ? `skry: AgentLens is now Skry — moved ${LEGACY_DIR}/ to ${TARGET_DIR}/ (your session history is kept).`
      : `skry: AgentLens is now Skry — copied ${LEGACY_DIR}/ to ${TARGET_DIR}/; ` +
          `the original was kept because it could not be moved. Delete ${LEGACY_DIR}/ when done.`
  );
  return { status };
}

/** Folds the WAL into the main file so the database is a single file to move. */
function checkpoint(dbFile: string): void {
  if (!fs.existsSync(dbFile)) return;
  try {
    const db = openSqlite(dbFile);
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    db.close();
  } catch {
    // A locked or corrupt legacy DB is still moved as-is; SQLite replays a
    // WAL file that travels with it.
  }
}

function recordMigration(dbFile: string, verify: boolean): void {
  const db = openSqlite(dbFile);
  try {
    if (verify) {
      const row = db.prepare("PRAGMA integrity_check").get() as
        | { integrity_check: string }
        | undefined;
      if (row?.integrity_check !== "ok") {
        throw new Error(`copied database failed integrity_check: ${row?.integrity_check ?? "?"}`);
      }
    }
    db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    db.prepare(
      "INSERT INTO meta (key, value) VALUES ('migrated_from', ?) " +
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    ).run(LEGACY_DIR);
  } finally {
    db.close();
  }
}
