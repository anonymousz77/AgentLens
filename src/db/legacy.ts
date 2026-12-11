/**
 * One-time migration of AgentLens-era data (`.agentlens/agentlens.db`) to the
 * Skry layout (`.skry/skry.db`). See ADR-0002. Called only through
 * `dataDir()` in ./paths.ts.
 *
 * Ordering makes the directory rename the single commit point: the database
 * files are renamed *inside* `.agentlens/` first, then the directory is
 * renamed. Another process therefore sees either the complete legacy layout or
 * the complete Skry layout, never a `.skry/` without its database. Concurrent
 * Skry processes (e.g. hooks firing together) serialise on a lock file inside
 * the legacy directory. If the move is blocked (an old AgentLens process holds
 * the files open on Windows), nothing is copied: the caller keeps using the
 * legacy directory in place, so data can never fork into two copies.
 */
import fs from "node:fs";
import path from "node:path";
import { openSqlite } from "./driver";

// Kept local (not imported from ./paths) to avoid an import cycle; paths.ts
// exports the same values and a test asserts they match.
export const LEGACY_DIR = ".agentlens";
export const LEGACY_DB = "agentlens.db";
export const TARGET_DIR = ".skry";
export const TARGET_DB = "skry.db";
const LOCK_NAME = ".skry-migrating.lock";
const STALE_LOCK_MS = 60_000;

export type MigrationStatus = "none" | "migrated" | "conflict" | "blocked";

export interface MigrationResult {
  status: MigrationStatus;
}

export interface MigrationIo {
  renameSync: (from: string, to: string) => void;
  sleep: (ms: number) => void;
  now: () => number;
}

const defaultIo: MigrationIo = {
  renameSync: (a, b) => fs.renameSync(a, b),
  sleep: (ms) => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  },
  now: () => Date.now(),
};

type Log = (message: string) => void;
const defaultLog: Log = (message) => process.stderr.write(`${message}\n`);
const warned = new Set<string>();

function warnOnce(key: string, log: Log, message: string): void {
  if (warned.has(key)) return;
  warned.add(key);
  log(message);
}

export function migrateLegacyDataDir(
  repoRoot: string,
  log: Log = defaultLog,
  io: MigrationIo = defaultIo
): MigrationResult {
  const legacy = path.join(repoRoot, LEGACY_DIR);
  const target = path.join(repoRoot, TARGET_DIR);

  if (!fs.existsSync(legacy)) return { status: "none" };
  if (fs.existsSync(target)) {
    warnOnce(
      `conflict:${repoRoot}`,
      log,
      `skry: both ${TARGET_DIR}/ and ${LEGACY_DIR}/ exist; using ${TARGET_DIR}/. ` +
        `Delete ${LEGACY_DIR}/ once you no longer need it.`
    );
    return { status: "conflict" };
  }

  const lock = acquireLock(path.join(legacy, LOCK_NAME), target, io);
  if (lock === "done-elsewhere") return { status: "none" };
  if (lock === "busy") return blocked(repoRoot, log, "another Skry process is migrating it");

  const renamed: Array<[string, string]> = [];
  try {
    if (!fs.existsSync(path.join(legacy, LEGACY_DB)) && fs.existsSync(target)) return { status: "none" };
    checkpoint(path.join(legacy, LEGACY_DB));

    // Step 1: rename the database files inside the legacy directory.
    for (const suffix of ["", "-wal", "-shm"]) {
      const from = path.join(legacy, LEGACY_DB + suffix);
      if (!fs.existsSync(from)) continue;
      const to = path.join(legacy, TARGET_DB + suffix);
      try {
        io.renameSync(from, to);
        renamed.push([from, to]);
      } catch (err) {
        if (!isLockedError(err)) throw err;
        undo(renamed, io);
        return blocked(repoRoot, log, "its database is open in another process (an old AgentLens watch or dashboard?)");
      }
    }
    const dbFile = path.join(legacy, TARGET_DB);
    if (fs.existsSync(dbFile)) recordMigration(dbFile);

    // Step 2: the commit point — one atomic directory rename.
    try {
      io.renameSync(legacy, target);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT" && fs.existsSync(target)) {
        return { status: "none" };
      }
      if (!isLockedError(err)) throw err;
      return blocked(repoRoot, log, "the directory is in use by another process");
    }
  } finally {
    releaseLock(legacy, target);
  }

  log(`skry: AgentLens is now Skry — moved ${LEGACY_DIR}/ to ${TARGET_DIR}/ (your session history is kept).`);
  return { status: "migrated" };
}

function blocked(repoRoot: string, log: Log, why: string): MigrationResult {
  warnOnce(
    `blocked:${repoRoot}`,
    log,
    `skry: could not move ${LEGACY_DIR}/ to ${TARGET_DIR}/ because ${why}; using ${LEGACY_DIR}/ in place for now. ` +
      `Stop running AgentLens processes and run any skry command to finish the move.`
  );
  return { status: "blocked" };
}

function isLockedError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === "EPERM" || code === "EBUSY" || code === "EACCES";
}

function undo(renamed: Array<[string, string]>, io: MigrationIo): void {
  for (const [from, to] of renamed.reverse()) {
    try {
      io.renameSync(to, from);
    } catch {
      /* best effort; dataDir() tolerates either filename */
    }
  }
}

type LockOutcome = "acquired" | "done-elsewhere" | "busy";

function acquireLock(lockFile: string, target: string, io: MigrationIo): LockOutcome {
  const deadline = io.now() + 5_000;
  for (;;) {
    try {
      fs.closeSync(fs.openSync(lockFile, "wx"));
      return "acquired";
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return fs.existsSync(target) ? "done-elsewhere" : "busy";
      if (code !== "EEXIST") throw err;
    }
    try {
      if (io.now() - fs.statSync(lockFile).mtimeMs > STALE_LOCK_MS) {
        fs.rmSync(lockFile, { force: true }); // the holder crashed
        continue;
      }
    } catch {
      if (fs.existsSync(target)) return "done-elsewhere";
      continue; // lock vanished between calls — retry
    }
    if (io.now() >= deadline) return "busy";
    io.sleep(50);
  }
}

function releaseLock(legacy: string, target: string): void {
  for (const dir of [legacy, target]) {
    try {
      fs.rmSync(path.join(dir, LOCK_NAME), { force: true });
    } catch {
      /* ignore */
    }
  }
}

/** Folds the WAL into the main file so the database is self-contained. */
function checkpoint(dbFile: string): void {
  if (!fs.existsSync(dbFile)) return;
  try {
    const db = openSqlite(dbFile);
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    db.close();
  } catch {
    // A locked legacy DB is renamed with its WAL beside it; SQLite replays a
    // WAL file that travels with its database.
  }
}

function recordMigration(dbFile: string): void {
  const db = openSqlite(dbFile);
  try {
    db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    db.prepare(
      "INSERT INTO meta (key, value) VALUES ('migrated_from', ?) " +
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    ).run(LEGACY_DIR);
  } finally {
    db.close();
  }
}

/** Test hook. */
export function resetMigrationWarnings(): void {
  warned.clear();
}
