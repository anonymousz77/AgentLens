import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openSqlite } from "./driver";
import { migrateLegacyDataDir, resetMigrationWarnings, type MigrationIo } from "./legacy";
import { DB_FILENAME, LEGACY_DB_FILENAME, LEGACY_DIR, SKRY_DIR, resetDataDirCache } from "./paths";
import { isInitialized, openDatabase } from "./database";
import { loadCiConfig } from "../config";

let repo: string;
beforeEach(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), "skry-legacy-"));
  resetDataDirCache();
  resetMigrationWarnings();
});
afterEach(() => {
  fs.rmSync(repo, { recursive: true, force: true });
});

/** Builds a populated AgentLens-era data directory. */
function seedLegacy(config = '{"version":1,"ci":{"min_score":90}}\n'): void {
  const dir = path.join(repo, LEGACY_DIR);
  fs.mkdirSync(dir);
  const db = openSqlite(path.join(dir, LEGACY_DB_FILENAME));
  db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  db.exec("CREATE TABLE marker (v TEXT)");
  db.prepare("INSERT INTO marker VALUES (?)").run("from-agentlens");
  db.close();
  fs.writeFileSync(path.join(dir, "config.json"), config);
  fs.writeFileSync(path.join(dir, ".gitignore"), "*\n");
}

const quiet = () => {};
const realIo: MigrationIo = {
  renameSync: (a, b) => fs.renameSync(a, b),
  sleep: () => {},
  now: () => Date.now(),
};
const lockedError = () => Object.assign(new Error("locked"), { code: "EPERM" });

function readMarker(dbFile: string): unknown {
  const db = openSqlite(dbFile, { readOnly: true });
  try {
    return db.prepare("SELECT v FROM marker").get();
  } finally {
    db.close();
  }
}

describe("migrateLegacyDataDir", () => {
  it("does nothing when there is no legacy directory", () => {
    expect(migrateLegacyDataDir(repo, quiet).status).toBe("none");
    expect(fs.existsSync(path.join(repo, SKRY_DIR))).toBe(false);
  });

  it("moves .agentlens/ to .skry/ and renames the database, keeping data", () => {
    seedLegacy();
    const log = vi.fn();
    expect(migrateLegacyDataDir(repo, log).status).toBe("migrated");

    expect(fs.existsSync(path.join(repo, LEGACY_DIR))).toBe(false);
    const dbFile = path.join(repo, SKRY_DIR, DB_FILENAME);
    expect(readMarker(dbFile)).toEqual({ v: "from-agentlens" });
    expect(fs.existsSync(path.join(repo, SKRY_DIR, LEGACY_DB_FILENAME))).toBe(false);
    expect(fs.existsSync(path.join(repo, SKRY_DIR, ".skry-migrating.lock"))).toBe(false);
    const db = openSqlite(dbFile, { readOnly: true });
    expect(db.prepare("SELECT value FROM meta WHERE key = 'migrated_from'").get()).toEqual({ value: LEGACY_DIR });
    db.close();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("AgentLens is now Skry"));
  });

  it("is idempotent — a second run is a no-op", () => {
    seedLegacy();
    migrateLegacyDataDir(repo, quiet);
    expect(migrateLegacyDataDir(repo, quiet).status).toBe("none");
  });

  it("prefers .skry/ when both exist and warns once", () => {
    seedLegacy();
    fs.mkdirSync(path.join(repo, SKRY_DIR));
    const log = vi.fn();
    expect(migrateLegacyDataDir(repo, log).status).toBe("conflict");
    expect(migrateLegacyDataDir(repo, log).status).toBe("conflict");
    expect(fs.existsSync(path.join(repo, LEGACY_DIR, LEGACY_DB_FILENAME))).toBe(true);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("never creates a .skry/ without its database (rename order)", () => {
    seedLegacy();
    const seen: string[] = [];
    const io: MigrationIo = {
      ...realIo,
      renameSync: (from, to) => {
        if (from.endsWith(LEGACY_DIR)) {
          seen.push(fs.existsSync(path.join(from, DB_FILENAME)) ? "db-ready" : "db-missing");
        }
        fs.renameSync(from, to);
      },
    };
    migrateLegacyDataDir(repo, quiet, io);
    expect(seen).toEqual(["db-ready"]);
  });

  it("uses the legacy directory in place when the database file is locked — no copy", () => {
    seedLegacy();
    const io: MigrationIo = {
      ...realIo,
      renameSync: (from, to) => {
        if (from.endsWith(LEGACY_DB_FILENAME)) throw lockedError();
        fs.renameSync(from, to);
      },
    };
    const log = vi.fn();
    expect(migrateLegacyDataDir(repo, log, io).status).toBe("blocked");
    expect(fs.existsSync(path.join(repo, SKRY_DIR))).toBe(false);
    expect(fs.existsSync(path.join(repo, LEGACY_DIR, LEGACY_DB_FILENAME))).toBe(true);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("using .agentlens/ in place"));
  });

  it("leaves a usable database when only the directory rename is blocked", () => {
    seedLegacy();
    const io: MigrationIo = {
      ...realIo,
      renameSync: (from, to) => {
        if (from.endsWith(LEGACY_DIR)) throw lockedError();
        fs.renameSync(from, to);
      },
    };
    expect(migrateLegacyDataDir(repo, quiet, io).status).toBe("blocked");
    expect(fs.existsSync(path.join(repo, SKRY_DIR))).toBe(false);
    expect(readMarker(path.join(repo, LEGACY_DIR, DB_FILENAME))).toEqual({ v: "from-agentlens" });
    // A later, unblocked run finishes the move.
    expect(migrateLegacyDataDir(repo, quiet, realIo).status).toBe("migrated");
    expect(readMarker(path.join(repo, SKRY_DIR, DB_FILENAME))).toEqual({ v: "from-agentlens" });
  });

  it("waits for a concurrent migration instead of racing it", () => {
    seedLegacy();
    fs.writeFileSync(path.join(repo, LEGACY_DIR, ".skry-migrating.lock"), "");
    let slept = 0;
    const io: MigrationIo = {
      ...realIo,
      sleep: () => {
        slept++;
        if (slept === 2) {
          // the other process finishes the move while we wait
          fs.renameSync(path.join(repo, LEGACY_DIR, LEGACY_DB_FILENAME), path.join(repo, LEGACY_DIR, DB_FILENAME));
          fs.renameSync(path.join(repo, LEGACY_DIR), path.join(repo, SKRY_DIR));
        }
      },
    };
    expect(migrateLegacyDataDir(repo, quiet, io).status).toBe("none");
    expect(readMarker(path.join(repo, SKRY_DIR, DB_FILENAME))).toEqual({ v: "from-agentlens" });
  });

  it("breaks a stale lock left by a crashed process", () => {
    seedLegacy();
    const lock = path.join(repo, LEGACY_DIR, ".skry-migrating.lock");
    fs.writeFileSync(lock, "");
    const old = new Date(Date.now() - 120_000);
    fs.utimesSync(lock, old, old);
    expect(migrateLegacyDataDir(repo, quiet, realIo).status).toBe("migrated");
  });

  it("reports blocked when a live lock is held past the deadline", () => {
    seedLegacy();
    fs.writeFileSync(path.join(repo, LEGACY_DIR, ".skry-migrating.lock"), "");
    let t = Date.now();
    const io: MigrationIo = { ...realIo, now: () => (t += 1_000) };
    expect(migrateLegacyDataDir(repo, quiet, io).status).toBe("blocked");
    expect(fs.existsSync(path.join(repo, LEGACY_DIR, LEGACY_DB_FILENAME))).toBe(true);
  });
});

describe("every entry point migrates through dataDir()", () => {
  it("isInitialized() sees a legacy repo as initialized after migrating it", () => {
    seedLegacy();
    expect(isInitialized(repo)).toBe(true);
    expect(fs.existsSync(path.join(repo, SKRY_DIR, DB_FILENAME))).toBe(true);
  });

  it("openDatabase() migrates, then applies the current schema", () => {
    seedLegacy();
    const db = openDatabase(repo);
    expect(db.prepare("SELECT v FROM marker").get()).toEqual({ v: "from-agentlens" });
    expect(db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()).toBeDefined();
    db.close();
  });

  it("config loaders read migrated settings even when no DB command ran first", () => {
    seedLegacy();
    expect(loadCiConfig(repo).min_score).toBe(90);
    expect(fs.existsSync(path.join(repo, SKRY_DIR, "config.json"))).toBe(true);
  });
});
