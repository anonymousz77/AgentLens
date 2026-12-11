/**
 * The single resolver for where Skry keeps per-repository data. Every path
 * (database, config, active-session file, caches, logs) goes through
 * `dataDir()`, so the AgentLens → Skry migration (ADR-0002) runs before any of
 * them is read, and a repository that cannot be migrated is used in place
 * instead of being forked into two diverging copies.
 */
import fs from "node:fs";
import path from "node:path";
import {
  LEGACY_DB as LEGACY_DB_FILENAME,
  LEGACY_DIR,
  TARGET_DB as DB_FILENAME,
  TARGET_DIR as SKRY_DIR,
  migrateLegacyDataDir,
  type MigrationResult,
} from "./legacy";

export { DB_FILENAME, LEGACY_DB_FILENAME, LEGACY_DIR, SKRY_DIR };

export interface DataDir {
  /** Absolute path of the data directory. */
  dir: string;
  /** Absolute path of the SQLite database file. */
  dbFile: string;
  /** True when an AgentLens directory is used in place (migration blocked). */
  legacyInPlace: boolean;
}

const resolved = new Map<string, DataDir>();

export function dataDir(repoRoot: string): DataDir {
  const key = path.resolve(repoRoot);
  const cached = resolved.get(key);
  if (cached) return cached;

  const result: MigrationResult = migrateLegacyDataDir(key);
  const out: DataDir =
    result.status === "blocked"
      ? {
          dir: path.join(key, LEGACY_DIR),
          dbFile: path.join(key, LEGACY_DIR, legacyDbName(path.join(key, LEGACY_DIR))),
          legacyInPlace: true,
        }
      : { dir: path.join(key, SKRY_DIR), dbFile: path.join(key, SKRY_DIR, DB_FILENAME), legacyInPlace: false };

  // Only remember settled outcomes; "none" on an empty repo may change after `init`.
  if (result.status !== "none" || fs.existsSync(out.dir)) resolved.set(key, out);
  return out;
}

/** A blocked migration may have renamed the DB file but not the directory. */
function legacyDbName(dir: string): string {
  return fs.existsSync(path.join(dir, DB_FILENAME)) ? DB_FILENAME : LEGACY_DB_FILENAME;
}

/** Test hook: forget resolved locations. */
export function resetDataDirCache(): void {
  resolved.clear();
}
