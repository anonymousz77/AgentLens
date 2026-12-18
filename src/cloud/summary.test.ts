import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDatabase } from "../db/database";
import type { Db } from "../db/driver";
import { DEFAULT_POLICY } from "./redact";
import { backoffDelay, parseRetryAfter, planBatches } from "./client";
import { loadLocalSessions, normaliseRemote, summaryHash, toSummary, type SummaryContext } from "./summary";
import { ingestUrl } from "./config";

let repo: string;
let db: Db;

const ctx = (over: Partial<SummaryContext> = {}): SummaryContext => ({
  policy: DEFAULT_POLICY,
  salt: null,
  remoteUrl: "github.com/acme/app",
  breakdown: () => [{ reason: "tests regressed (1) in src/a.ts", delta: -5 }],
  ...over,
});

beforeEach(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), "skry-sum-"));
  db = openDatabase(repo);
});

afterEach(() => {
  db.close();
  fs.rmSync(repo, { recursive: true, force: true });
});

function insert(id: string, extra = "") {
  db.prepare(
    `INSERT INTO sessions (id, repo_path, agent_name, started_at, ended_at, score, tokens, cost_usd, cost_estimated, task)
     VALUES (?, '/abs/repo', 'aider', '2026-12-01T08:00:00Z', '2026-12-01T08:30:00Z', 91.5, NULL, NULL, 1, NULL)${extra}`
  ).run(id);
}

describe("loadLocalSessions + toSummary", () => {
  it("summarises a schema-v4 database: no usage rows, estimated cost source", () => {
    insert("v4");
    db.prepare("UPDATE sessions SET tokens = 900, cost_usd = 0.01 WHERE id = 'v4'").run();
    const [s] = loadLocalSessions(db);
    const sum = toSummary(s!, ctx());
    expect(sum.usage).toEqual({
      tokens: 900, input_tokens: null, output_tokens: null, cache_read_tokens: null, cache_write_tokens: null,
      cost_usd: 0.01, cost_source: "estimated", active_ms: null,
    });
    expect(sum.started_at).toBe("2026-12-01T08:00:00.000Z");
    expect(sum.score_breakdown).toEqual([{ reason: "tests regressed (1) in [path]", delta: -5 }]);
    expect(sum.repo).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(sum.diff).toBeNull();
    expect(sum.usage?.cost_source).toBe("estimated");
  });

  it("reads capture tables (schema v5) when present, and skips unfinished capture sessions", () => {
    db.exec(`ALTER TABLE sessions ADD COLUMN capture_state TEXT;
             ALTER TABLE sessions ADD COLUMN score_status TEXT;
             ALTER TABLE sessions ADD COLUMN cost_source TEXT;
             CREATE TABLE agent_usage (id TEXT PRIMARY KEY, session_id TEXT, source TEXT, agent_session_id TEXT, model TEXT,
               input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER,
               cost_usd REAL, cost_source TEXT, started_at TEXT, ended_at TEXT, active_ms INTEGER, parse_stats TEXT);
             CREATE TABLE tool_calls (session_id TEXT, source TEXT, tool_name TEXT, count INTEGER, errors INTEGER, total_ms INTEGER);`);
    insert("done");
    insert("pending");
    db.prepare("UPDATE sessions SET capture_state = 'pending' WHERE id = 'pending'").run();
    db.prepare("UPDATE sessions SET capture_state = 'done', score_status = 'partial', cost_source = 'reported' WHERE id = 'done'").run();
    db.prepare(
      `INSERT INTO agent_usage VALUES ('u1', 'done', 'claude-code', 'a', 'claude-opus-4-1', 1000, 200, 5000, 100, 0.5, 'reported', NULL, NULL, 60000, '{}'),
                                      ('u2', 'done', 'otlp', 'b', NULL, 10, 2, NULL, NULL, 0.25, 'reported', NULL, NULL, NULL, '{}')`
    ).run();
    db.prepare(
      `INSERT INTO tool_calls VALUES ('done', 'claude-code', 'Bash', 3, 1, 1200), ('done', 'otlp', 'Bash', 2, 0, 300), ('done', 'claude-code', 'Edit', 5, 0, NULL)`
    ).run();

    const sessions = loadLocalSessions(db);
    expect(sessions.map((s) => s.id)).toEqual(["done"]);
    const sum = toSummary(sessions[0]!, ctx());
    expect(sum.model).toBe("claude-opus-4-1");
    expect(sum.score_status).toBe("partial");
    expect(sum.usage).toMatchObject({ tokens: 1212, input_tokens: 1010, output_tokens: 202, cache_read_tokens: 5000, cost_usd: 0.75, cost_source: "reported", active_ms: 60000 });
    expect(sum.tool_calls).toEqual([
      { tool: "Bash", calls: 5, errors: 1, total_ms: 1500 },
      { tool: "Edit", calls: 5, errors: 0, total_ms: null },
    ]);
  });

  it("applies drop and hash policies and produces a stable hash", () => {
    insert("p");
    const [s] = loadLocalSessions(db);
    const dropped = toSummary(s!, ctx({ policy: { ...DEFAULT_POLICY, agent: "drop", repo: "drop", regressions: "drop" } }));
    expect(dropped.agent).toBeNull();
    expect(dropped.repo).toBeNull();
    const hashed = toSummary(s!, ctx({ policy: { ...DEFAULT_POLICY, agent: "hash" }, salt: "s" }));
    expect(hashed.agent).toMatch(/^h:/);
    expect(hashed.repo).toMatch(/^h:[0-9a-f]{32}$/);
    expect(summaryHash(toSummary(s!, ctx()))).toBe(summaryHash(toSummary(s!, ctx())));
    expect(summaryHash(hashed)).not.toBe(summaryHash(toSummary(s!, ctx())));
  });
});

describe("normaliseRemote", () => {
  it("gives SSH and HTTPS remotes of one repository the same identity", () => {
    const expected = "github.com/acme/app";
    for (const url of [
      "git@github.com:acme/app.git",
      "https://github.com/acme/app.git",
      "https://user:token@GitHub.com/acme/app/",
      "ssh://git@github.com:22/acme/app.git",
      "git@github.com:acme/app",
    ]) {
      expect(normaliseRemote(url)).toBe(expected);
    }
    expect(normaliseRemote("/local/path/repo")).toBeNull();
    expect(normaliseRemote("C:\\repos\\app")).toBeNull();
    expect(normaliseRemote("")).toBeNull();
  });
});

describe("client helpers", () => {
  it("parses Retry-After as seconds or a date", () => {
    expect(parseRetryAfter("3")).toBe(3000);
    expect(parseRetryAfter(new Date(10_000).toUTCString(), 4_000)).toBe(6000);
    expect(parseRetryAfter("soon")).toBeNull();
    expect(parseRetryAfter(null)).toBeNull();
  });

  it("backs off exponentially with full jitter, capped, never below Retry-After", () => {
    expect(backoffDelay(0, 500, 30_000, () => 1, null)).toBe(500);
    expect(backoffDelay(3, 500, 30_000, () => 1, null)).toBe(4000);
    expect(backoffDelay(10, 500, 30_000, () => 1, null)).toBe(30_000);
    expect(backoffDelay(2, 500, 30_000, () => 0, 7000)).toBe(7000);
    expect(backoffDelay(2, 500, 30_000, () => 0, 90_000)).toBe(30_000);
  });

  it("cuts batches by size as well as count", () => {
    insert("x");
    const [s] = loadLocalSessions(db);
    const base = toSummary(s!, ctx());
    const items = Array.from({ length: 10 }, (_, i) => ({ summary: { ...base, id: `x${i}`, task: "t".repeat(1900) }, hash: String(i) }));
    const batches = planBatches(items, 50, 5000);
    expect(batches.length).toBeGreaterThan(2);
    for (const b of batches) expect(b.sessions.length).toBeLessThanOrEqual(3);
    expect(batches.flatMap((b) => b.sessions.map((x) => x.id))).toEqual(items.map((i) => i.summary.id));
  });

  it("builds the ingest URL from a base URL", () => {
    expect(ingestUrl("https://cloud.example.com").toString()).toBe("https://cloud.example.com/api/v1/ingest");
    expect(ingestUrl("https://cloud.example.com/api/v1/ingest/").toString()).toBe("https://cloud.example.com/api/v1/ingest");
    expect(ingestUrl("http://localhost:3000/").toString()).toBe("http://localhost:3000/api/v1/ingest");
  });
});
