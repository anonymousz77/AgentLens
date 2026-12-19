import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "./database";
import { resolveSession } from "./sessions";
import { runScore } from "../commands/score";

// Real databases on disk: as slow as the other database tests on windows-latest.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

let repo: string;
beforeEach(() => {
  repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "skry-resolve-")));
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(repo, { recursive: true, force: true });
});

function addSessions(...ids: string[]): void {
  const db = openDatabase(repo);
  try {
    for (const [i, id] of ids.entries()) {
      db.prepare("INSERT INTO sessions (id, repo_path, agent_name, started_at, ended_at) VALUES (?, ?, 'aider', ?, ?)").run(
        id,
        repo,
        `2026-12-18T10:0${i}:00.000Z`,
        `2026-12-18T10:0${i}:30.000Z`
      );
    }
  } finally {
    db.close();
  }
}

const A = "1a2b3c4d-1111-4111-8111-111111111111";
const B = "1a2b3c4d-2222-4222-8222-222222222222";
const C = "9f8e7d6c-3333-4333-8333-333333333333";

describe("resolveSession", () => {
  it("finds a session by full id or a unique prefix of 4 or more characters", () => {
    addSessions(A, C);
    const db = openDatabase(repo);
    try {
      expect(resolveSession(db, A).id).toBe(A);
      expect(resolveSession(db, "9f8e").id).toBe(C);
      expect(resolveSession(db, "9F8E7D6C").id).toBe(C);
      expect(() => resolveSession(db, "9f8")).toThrow(/Session not found: 9f8/);
      expect(() => resolveSession(db, "zzzz")).toThrow(/Session not found/);
      expect(() => resolveSession(db, "%")).toThrow(/Session not found/);
      expect(() => resolveSession(db, "1a2_")).toThrow(/Session not found/);
    } finally {
      db.close();
    }
  });

  it("lists the matches when a prefix is ambiguous", () => {
    addSessions(A, B);
    const db = openDatabase(repo);
    try {
      expect(() => resolveSession(db, "1a2b3c4d")).toThrow(/ambiguous/);
      try {
        resolveSession(db, "1a2b");
      } catch (e) {
        expect(String(e)).toContain(A);
        expect(String(e)).toContain(B);
      }
    } finally {
      db.close();
    }
  });
});

describe("skry score <prefix>", () => {
  it("scores the session whose id starts with the 8 characters `skry sessions` shows", () => {
    addSessions(A, C);
    const out: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((s) => (out.push(String(s)), true));
    runScore(repo, C.slice(0, 8), { json: true });
    expect(JSON.parse(out.join("")).session.id).toBe(C);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    runScore(repo, C.slice(0, 8));
    expect(log.mock.calls.flat().join("\n")).toContain("#9f8e7d6c");
  });
});
