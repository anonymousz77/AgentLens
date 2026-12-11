import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isSqliteExperimentalWarning, openSqlite, transaction } from "./driver";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "skry-driver-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function freshDb() {
  const db = openSqlite(path.join(dir, "t.db"));
  db.exec("CREATE TABLE t (v INTEGER NOT NULL)");
  return db;
}

describe("openSqlite", () => {
  it("opens read-write in WAL mode with foreign keys on", () => {
    const db = freshDb();
    expect(db.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    expect(db.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
    db.close();
  });

  it("opens read-only and rejects writes", () => {
    freshDb().close();
    const ro = openSqlite(path.join(dir, "t.db"), { readOnly: true });
    expect(() => ro.exec("INSERT INTO t VALUES (1)")).toThrow(/readonly/i);
    ro.close();
  });
});

describe("transaction", () => {
  it("commits on success", () => {
    const db = freshDb();
    transaction(db, () => {
      db.prepare("INSERT INTO t VALUES (?)").run(1);
      db.prepare("INSERT INTO t VALUES (?)").run(2);
    });
    expect(db.prepare("SELECT COUNT(*) AS n FROM t").get()).toEqual({ n: 2 });
    db.close();
  });

  it("rolls back everything when the body throws", () => {
    const db = freshDb();
    expect(() =>
      transaction(db, () => {
        db.prepare("INSERT INTO t VALUES (?)").run(1);
        throw new Error("boom");
      })
    ).toThrow("boom");
    expect(db.prepare("SELECT COUNT(*) AS n FROM t").get()).toEqual({ n: 0 });
    db.close();
  });

  it("rolls back only the inner block when a nested failure is caught", () => {
    const db = freshDb();
    transaction(db, () => {
      db.prepare("INSERT INTO t VALUES (?)").run(1);
      try {
        transaction(db, () => {
          db.prepare("INSERT INTO t VALUES (?)").run(2);
          throw new Error("inner");
        });
      } catch {
        /* handled by the caller */
      }
      db.prepare("INSERT INTO t VALUES (?)").run(3);
    });
    expect(db.prepare("SELECT v FROM t ORDER BY v").all()).toEqual([{ v: 1 }, { v: 3 }]);
    db.close();
  });

  it("rethrows the original error even if ROLLBACK fails", () => {
    const db = freshDb();
    expect(() =>
      transaction(db, () => {
        db.exec("ROLLBACK"); // simulate SQLite aborting the transaction itself
        throw new Error("disk full");
      })
    ).toThrow("disk full");
    // the connection is usable afterwards
    transaction(db, () => db.prepare("INSERT INTO t VALUES (?)").run(9));
    expect(db.prepare("SELECT COUNT(*) AS n FROM t").get()).toEqual({ n: 1 });
    db.close();
  });

  it("rolls back the outer transaction when the outer body throws", () => {
    const db = freshDb();
    expect(() =>
      transaction(db, () => {
        transaction(db, () => db.prepare("INSERT INTO t VALUES (?)").run(1));
        throw new Error("outer fails");
      })
    ).toThrow("outer fails");
    expect(db.prepare("SELECT COUNT(*) AS n FROM t").get()).toEqual({ n: 0 });
    // and a later transaction still works (depth was reset)
    transaction(db, () => db.prepare("INSERT INTO t VALUES (?)").run(3));
    expect(db.prepare("SELECT COUNT(*) AS n FROM t").get()).toEqual({ n: 1 });
    db.close();
  });
});

describe("isSqliteExperimentalWarning", () => {
  it("matches only the SQLite experimental warning", () => {
    expect(isSqliteExperimentalWarning("SQLite is an experimental feature", ["ExperimentalWarning"])).toBe(true);
    expect(isSqliteExperimentalWarning("SQLite is an experimental feature", [{ type: "ExperimentalWarning" }])).toBe(true);
    expect(isSqliteExperimentalWarning("Fetch is experimental", ["ExperimentalWarning"])).toBe(false);
    expect(isSqliteExperimentalWarning("SQLite thing", ["DeprecationWarning"])).toBe(false);
  });
});
