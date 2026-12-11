import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openSqlite } from "./driver";
import { LEGACY_DB_FILENAME, LEGACY_DIR, migrateLegacyDataDir } from "./legacy";
import { DB_FILENAME, SKRY_DIR, isInitialized, openDatabase } from "./database";

let repo: string;
beforeEach(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), "skry-legacy-"));
});
afterEach(() => {
  fs.rmSync(repo, { recursive: true, force: true });
});

/** Builds a populated AgentLens-era data directory. */
function seedLegacy(): void {
  const dir = path.join(repo, LEGACY_DIR);
  fs.mkdirSync(dir);
  const db = openSqlite(path.join(dir, LEGACY_DB_FILENAME));
  db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  db.exec("CREATE TABLE marker (v TEXT)");
  db.prepare("INSERT INTO marker VALUES (?)").run("from-agentlens");
  db.close();
  fs.writeFileSync(path.join(dir, "config.json"), '{"version":1}\n');
  fs.writeFileSync(path.join(dir, ".gitignore"), "*\n");
}

const quiet = () => {};

describe("migrateLegacyDataDir", () => {
  it("does nothing when there is no legacy directory", () => {
    expect(migrateLegacyDataDir(repo, quiet).status).toBe("none");
    expect(fs.existsSync(path.join(repo, SKRY_DIR))).toBe(false);
  });

  it("moves .agentlens/ to .skry/ and renames the database, keeping data", () => {
    seedLegacy();
    const log = vi.fn();
    const result = migrateLegacyDataDir(repo, log);

    expect(result.status).toBe("migrated");
    expect(fs.existsSync(path.join(repo, LEGACY_DIR))).toBe(false);
    const dbFile = path.join(repo, SKRY_DIR, DB_FILENAME);
    expect(fs.existsSync(dbFile)).toBe(true);
    expect(fs.existsSync(path.join(repo, SKRY_DIR, LEGACY_DB_FILENAME))).toBe(false);
    expect(fs.readFileSync(path.join(repo, SKRY_DIR, "config.json"), "utf8")).toContain('"version":1');

    const db = openSqlite(dbFile, { readOnly: true });
    expect(db.prepare("SELECT v FROM marker").get()).toEqual({ v: "from-agentlens" });
    expect(db.prepare("SELECT value FROM meta WHERE key = 'migrated_from'").get()).toEqual({
      value: LEGACY_DIR,
    });
    db.close();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("AgentLens is now Skry"));
  });

  it("is idempotent — a second run is a no-op", () => {
    seedLegacy();
    migrateLegacyDataDir(repo, quiet);
    expect(migrateLegacyDataDir(repo, quiet).status).toBe("none");
  });

  it("prefers .skry/ when both exist and leaves the stale directory untouched", () => {
    seedLegacy();
    fs.mkdirSync(path.join(repo, SKRY_DIR));
    const log = vi.fn();
    expect(migrateLegacyDataDir(repo, log).status).toBe("conflict");
    expect(fs.existsSync(path.join(repo, LEGACY_DIR, LEGACY_DB_FILENAME))).toBe(true);
    expect(log).toHaveBeenCalledWith(expect.stringContaining(LEGACY_DIR));
  });

  it("falls back to copy-and-verify when the rename fails, keeping the source", () => {
    seedLegacy();
    const renameSync = vi.fn((from: fs.PathLike, to: fs.PathLike) => {
      // Fail only the directory rename; allow the db file rename inside .skry/
      if (String(from).endsWith(LEGACY_DIR)) {
        const err = new Error("cross-device") as NodeJS.ErrnoException;
        err.code = "EXDEV";
        throw err;
      }
      fs.renameSync(from, to);
    });
    const result = migrateLegacyDataDir(repo, quiet, { renameSync });
    expect(result.status).toBe("copied");
    expect(fs.existsSync(path.join(repo, LEGACY_DIR, LEGACY_DB_FILENAME))).toBe(true);
    const db = openSqlite(path.join(repo, SKRY_DIR, DB_FILENAME), { readOnly: true });
    expect(db.prepare("SELECT v FROM marker").get()).toEqual({ v: "from-agentlens" });
    db.close();
  });

  it("treats a concurrent migration by another process as success", () => {
    seedLegacy();
    const renameSync = vi.fn((from: fs.PathLike, to: fs.PathLike) => {
      if (String(from).endsWith(LEGACY_DIR)) {
        // Another process won the race: the legacy dir is already gone.
        fs.renameSync(from, to);
        const err = new Error("gone") as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      }
      fs.renameSync(from, to);
    });
    expect(migrateLegacyDataDir(repo, quiet, { renameSync }).status).toBe("none");
  });
});

describe("database entry points migrate automatically", () => {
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
});
