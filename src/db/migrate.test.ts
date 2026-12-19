import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { openSqlite } from "./driver";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { openDatabase } from "./database";
import { SCHEMA_VERSION, V5_SESSION_COLUMNS } from "./schema";

// Each test creates, migrates and deletes a real SQLite database: on a loaded
// Windows runner one test has taken 6.4 s, past vitest's 5 s default.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

// Builds a v2-schema DB (sessions table without task/cost_estimated) to simulate
// a database created before Phase 7c (schema v3).
function buildV2Db(dbFile: string): void {
  const db = openSqlite(dbFile);
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions (
      id           TEXT PRIMARY KEY,
      repo_path    TEXT NOT NULL,
      agent_name   TEXT,
      started_at   TEXT NOT NULL,
      ended_at     TEXT,
      git_base_sha TEXT,
      git_head_sha TEXT,
      score        REAL,
      tokens       INTEGER,
      cost_usd     REAL,
      notes        TEXT
    );
    CREATE TABLE IF NOT EXISTS diffs (
      id            TEXT PRIMARY KEY,
      session_id    TEXT NOT NULL REFERENCES sessions(id),
      files_changed INTEGER NOT NULL DEFAULT 0,
      lines_added   INTEGER NOT NULL DEFAULT 0,
      lines_removed INTEGER NOT NULL DEFAULT 0,
      patch         TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS checks (
      id           TEXT PRIMARY KEY,
      session_id   TEXT NOT NULL REFERENCES sessions(id),
      kind         TEXT NOT NULL,
      phase        TEXT NOT NULL DEFAULT 'final',
      passed       INTEGER NOT NULL DEFAULT 0,
      failed       INTEGER NOT NULL DEFAULT 0,
      total        INTEGER NOT NULL DEFAULT 0,
      coverage_pct REAL,
      runtime_ms   INTEGER,
      raw_output   TEXT
    );
    CREATE TABLE IF NOT EXISTS regressions (
      id          TEXT PRIMARY KEY,
      session_id  TEXT NOT NULL REFERENCES sessions(id),
      description TEXT NOT NULL,
      file        TEXT,
      hunk        TEXT,
      severity    TEXT NOT NULL DEFAULT 'medium'
    );
    CREATE TABLE IF NOT EXISTS judge_scores (
      id         TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id),
      dimension  TEXT NOT NULL,
      score      REAL NOT NULL,
      confidence REAL NOT NULL,
      rationale  TEXT
    );
    INSERT INTO meta (key, value) VALUES ('schema_version', '2');
    INSERT INTO sessions (id, repo_path, agent_name, started_at)
      VALUES ('test-session-001', '/repo', 'aider', '2025-01-01T00:00:00.000Z');
  `);
  db.close();
}

describe("schema migration v2 → v3", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "skry-migrate-test-"));
    // openDatabase looks for .skry/skry.db under the given repoRoot
    fs.mkdirSync(path.join(tmpDir, ".skry"));
    buildV2Db(path.join(tmpDir, ".skry", "skry.db"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("adds task and cost_estimated columns to existing DB", () => {
    const db = openDatabase(tmpDir);

    const columns = db
      .prepare("PRAGMA table_info(sessions)")
      .all() as Array<{ name: string }>;
    const names = columns.map((c) => c.name);

    expect(names).toContain("task");
    expect(names).toContain("cost_estimated");

    db.close();
  });

  it("preserves existing session rows after migration", () => {
    const db = openDatabase(tmpDir);

    const row = db
      .prepare("SELECT id, repo_path FROM sessions WHERE id = 'test-session-001'")
      .get() as { id: string; repo_path: string } | undefined;

    expect(row).toBeDefined();
    expect(row?.id).toBe("test-session-001");
    expect(row?.repo_path).toBe("/repo");

    db.close();
  });

  it("sets cost_estimated to 1 (default) for pre-existing sessions", () => {
    const db = openDatabase(tmpDir);

    const row = db
      .prepare("SELECT cost_estimated FROM sessions WHERE id = 'test-session-001'")
      .get() as { cost_estimated: number } | undefined;

    expect(row?.cost_estimated).toBe(1);

    db.close();
  });

  it("sets task to null for pre-existing sessions", () => {
    const db = openDatabase(tmpDir);

    const row = db
      .prepare("SELECT task FROM sessions WHERE id = 'test-session-001'")
      .get() as { task: string | null } | undefined;

    expect(row?.task).toBeNull();

    db.close();
  });

  it("updates schema_version to the current version in meta", () => {
    const db = openDatabase(tmpDir);

    const meta = db
      .prepare("SELECT value FROM meta WHERE key = 'schema_version'")
      .get() as { value: string } | undefined;

    expect(meta?.value).toBe(String(SCHEMA_VERSION));

    db.close();
  });

  it("adds checks.cached, marking existing rows as freshly run", () => {
    const db = openDatabase(tmpDir);
    const cols = db.prepare("PRAGMA table_info(checks)").all() as Array<{ name: string }>;
    expect(cols.map((c) => c.name)).toContain("cached");
    const rows = db.prepare("SELECT cached FROM checks").all() as Array<{ cached: number }>;
    expect(rows.every((r) => r.cached === 0)).toBe(true);
    db.close();
  });
});

describe("schema v6 (unrecognised test output)", () => {
  let tmpDir: string;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "skry-migrate-v6-"));
    fs.mkdirSync(path.join(tmpDir, ".skry"));
  });
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("is version 6", () => {
    expect(SCHEMA_VERSION).toBe(6);
  });

  for (const [label, prepare] of [
    ["an older database", () => buildV2Db(path.join(tmpDir, ".skry", "skry.db"))],
    ["a new database", () => {}],
  ] as const) {
    it(`gives ${label} checks.unparsed, marking existing rows as recognised`, () => {
      prepare();
      const db = openDatabase(tmpDir);
      if (label === "an older database") {
        db.prepare("INSERT INTO checks (id, session_id, kind, phase) VALUES ('c1', 'test-session-001', 'test', 'final')").run();
      }
      const cols = (db.prepare("PRAGMA table_info(checks)").all() as Array<{ name: string }>).map((c) => c.name);
      expect(cols).toContain("unparsed");
      const rows = db.prepare("SELECT unparsed FROM checks").all() as Array<{ unparsed: number }>;
      expect(rows.every((r) => r.unparsed === 0)).toBe(true);
      db.close();
    });

    it(`gives ${label} checks.exit_code, unknown (NULL) for existing rows`, () => {
      prepare();
      const db = openDatabase(tmpDir);
      if (label === "an older database") {
        db.prepare("INSERT INTO checks (id, session_id, kind, phase) VALUES ('c1', 'test-session-001', 'test', 'final')").run();
      }
      const cols = (db.prepare("PRAGMA table_info(checks)").all() as Array<{ name: string }>).map((c) => c.name);
      expect(cols).toContain("exit_code");
      const rows = db.prepare("SELECT exit_code FROM checks").all() as Array<{ exit_code: number | null }>;
      expect(rows.every((r) => r.exit_code === null)).toBe(true);
      db.close();
    });
  }
});

describe("schema v5 (session capture)", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "skry-migrate-v5-"));
    fs.mkdirSync(path.join(tmpDir, ".skry"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const columns = (db: ReturnType<typeof openDatabase>, table: string) =>
    (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);
  const tables = (db: ReturnType<typeof openDatabase>) =>
    (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((t) => t.name);

  for (const [label, prepare] of [
    ["an older database", () => buildV2Db(path.join(tmpDir, ".skry", "skry.db"))],
    ["a new database", () => {}],
  ] as const) {
    it(`gives ${label} the capture columns, tables and indexes`, () => {
      prepare();
      const db = openDatabase(tmpDir);
      const sessionCols = columns(db, "sessions");
      for (const [name] of V5_SESSION_COLUMNS) expect(sessionCols).toContain(name);
      expect(columns(db, "checks")).toEqual(expect.arrayContaining(["timed_out", "start_failed"]));
      expect(tables(db)).toEqual(expect.arrayContaining(["agent_usage", "tool_calls", "capture_events", "capture_worker"]));
      const indexes = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>).map(
        (i) => i.name
      );
      expect(indexes).toEqual(expect.arrayContaining(["idx_sessions_open_hook", "idx_sessions_capture_queue"]));
      db.close();
    });
  }

  it("is idempotent", () => {
    buildV2Db(path.join(tmpDir, ".skry", "skry.db"));
    openDatabase(tmpDir).close();
    const db = openDatabase(tmpDir);
    expect(columns(db, "sessions").filter((c) => c === "capture_state")).toHaveLength(1);
    db.close();
  });

  it("keeps existing sessions as non-hook sessions", () => {
    buildV2Db(path.join(tmpDir, ".skry", "skry.db"));
    const db = openDatabase(tmpDir);
    const row = db
      .prepare("SELECT capture_source, capture_state, capture_attempts, overlapped, score_status FROM sessions WHERE id = 'test-session-001'")
      .get();
    expect({ ...row }).toEqual({ capture_source: null, capture_state: null, capture_attempts: 0, overlapped: 0, score_status: null });
    db.close();
  });

  it("allows one open hook session per source and agent session", () => {
    const db = openDatabase(tmpDir);
    const insert = (id: string, source: string, agentId: string, state: string) =>
      db
        .prepare(
          "INSERT INTO sessions (id, repo_path, started_at, capture_source, agent_session_id, capture_state) VALUES (?, '/r', '2026-01-01', ?, ?, ?)"
        )
        .run(id, source, agentId, state);
    insert("a", "claude-code", "s1", "open");
    expect(() => insert("b", "claude-code", "s1", "open")).toThrow(/UNIQUE/);
    insert("c", "claude-code", "s1", "pending"); // a closed turn of the same agent session
    insert("d", "cursor", "s1", "open"); // another agent
    insert("e", "claude-code", "s2", "open");
    db.close();
  });

  it("rejects unknown capture states, score statuses and cost sources", () => {
    const db = openDatabase(tmpDir);
    const insert = (col: string, value: string) =>
      db.prepare(`INSERT INTO sessions (id, repo_path, started_at, ${col}) VALUES (?, '/r', '2026-01-01', ?)`).run(`${col}-${value}`, value);
    expect(() => insert("capture_state", "running")).toThrow(/CHECK/);
    expect(() => insert("score_status", "great")).toThrow(/CHECK/);
    expect(() => insert("cost_source", "guess")).toThrow(/CHECK/);
    insert("capture_state", "pending");
    insert("score_status", "checks-unrunnable");
    insert("cost_source", "unknown");
    db.close();
  });

  it("keeps a single worker lock row", () => {
    const db = openDatabase(tmpDir);
    db.prepare("INSERT INTO capture_worker (id, owner, pid, heartbeat_at) VALUES (1, 'o', 1, 't')").run();
    expect(() => db.prepare("INSERT INTO capture_worker (id, owner, pid, heartbeat_at) VALUES (2, 'o', 1, 't')").run()).toThrow(/CHECK/);
    db.close();
  });
});
