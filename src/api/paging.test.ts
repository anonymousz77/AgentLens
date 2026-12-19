import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../db/database";
import { insertDiff, insertRegression, insertSession, updateSessionScore } from "../db/sessions";
import { transaction } from "../db/driver";
import * as server from "./paging";
import * as dashboard from "../../dashboard/src/api/paging";
import { getSessionCount, getSessionPage, listSessionsSummary } from "./read";
import { handleApi } from "../server/api";
import type { SessionSummary } from "./types";

// Real databases, repositories or files on disk: one test has taken 4.2 s on
// windows-latest, close to vitest's 5 s default.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A repository with sessions that exercise every sort key, ties, missing values and odd names. */
function seededRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), "skry-paging-"));
  dirs.push(repo);
  const agents = ["claude-code", "codex", "gemini", null, "100%_agent", "back\\slash", "Ümit-agent"];
  const db = openDatabase(repo);
  transaction(db, () => {
    for (let i = 0; i < 37; i++) {
      const id = insertSession(db, { repo_path: repo, agent_name: agents[i % agents.length] ?? null, git_base_sha: null, notes: null });
      // Several sessions share a start time, so the id tie-break matters.
      db.prepare("UPDATE sessions SET started_at = ? WHERE id = ?").run(`2026-12-${String(1 + (i % 9)).padStart(2, "0")}T10:00:00.000Z`, id);
      if (i % 4 !== 0) updateSessionScore(db, id, (i * 37) % 101); // every fourth has no score
      if (i % 5 !== 0) insertDiff(db, { session_id: id, files_changed: i % 7, lines_added: (i * 13) % 50, lines_removed: i % 3, patch: "" });
      for (let r = 0; r < i % 3; r++) {
        insertRegression(db, { session_id: id, description: "regressed", file: null, hunk: null, severity: "high" });
      }
    }
  });
  db.close();
  return repo;
}

const queries = (): server.SessionPageQuery[] => {
  const out: server.SessionPageQuery[] = [];
  for (const sort of server.SESSION_SORT_KEYS) {
    for (const dir of ["asc", "desc"] as const) {
      for (const q of ["", "co", "CODE", "%", "_", "\\", "ümit", "ÜMIT-A", "no-such-agent"]) {
        for (const [offset, limit] of [[0, 5], [3, 10], [30, 100], [0, 500]] as const) {
          out.push({ sort, dir, q, offset, limit });
        }
      }
    }
  }
  return out;
};

describe("session paging", () => {
  it("the database page equals the in-memory page for every sort, filter and offset", () => {
    const repo = seededRepo();
    const all = listSessionsSummary(repo);
    expect(all).toHaveLength(37);
    for (const query of queries()) {
      const fromDb = getSessionPage(repo, query);
      const inMemory = server.pageSessions(all, query);
      expect(fromDb, JSON.stringify(query)).toEqual(inMemory);
    }
  });

  it("the dashboard's copy pages exactly like the server's", () => {
    const repo = seededRepo();
    const all = listSessionsSummary(repo);
    for (const query of queries()) {
      expect(dashboard.pageSessions(all, query)).toEqual(server.pageSessions(all, query));
    }
    const params = new URLSearchParams("limit=7&offset=2&sort=score&dir=asc&q=x");
    expect(dashboard.parseSessionPageQuery(params)).toEqual(server.parseSessionPageQuery(params));
    expect(dashboard.sessionPageSearch(server.DEFAULT_SESSION_QUERY)).toBe(server.sessionPageSearch(server.DEFAULT_SESSION_QUERY));
  });

  it("treats % _ and \\ in the filter as literal characters", () => {
    const repo = seededRepo();
    const base = { ...server.DEFAULT_SESSION_QUERY, limit: 500 };
    expect(getSessionPage(repo, { ...base, q: "%" }).sessions.every((s) => s.agent_name === "100%_agent")).toBe(true);
    expect(getSessionPage(repo, { ...base, q: "%" }).matched).toBe(5);
    expect(getSessionPage(repo, { ...base, q: "\\" }).sessions.every((s) => s.agent_name === "back\\slash")).toBe(true);
  });

  it("orders missing scores lowest and breaks ties by id in the same direction", () => {
    const repo = seededRepo();
    const page = getSessionPage(repo, { ...server.DEFAULT_SESSION_QUERY, sort: "score", dir: "asc", limit: 500 });
    const firstScored = page.sessions.findIndex((s) => s.score !== null);
    expect(page.sessions.slice(0, firstScored).every((s) => s.score === null)).toBe(true);
    expect(page.sessions.slice(firstScored).every((s) => s.score !== null)).toBe(true);
    const nullIds = page.sessions.slice(0, firstScored).map((s) => s.id);
    expect(nullIds).toEqual([...nullIds].sort());
  });

  it("reports totals and an empty page for an uninitialized repository", () => {
    const repo = mkdtempSync(join(tmpdir(), "skry-paging-empty-"));
    dirs.push(repo);
    expect(getSessionPage(repo, server.DEFAULT_SESSION_QUERY)).toEqual({ sessions: [], total: 0, matched: 0, offset: 0, limit: 100 });
    expect(getSessionCount(repo)).toBe(0);
    expect(getSessionCount(seededRepo())).toBe(37);
  });
});

describe("parseSessionPageQuery", () => {
  const parse = (s: string) => server.parseSessionPageQuery(new URLSearchParams(s));

  it("uses defaults for missing or invalid values and clamps the rest", () => {
    expect(parse("")).toEqual(server.DEFAULT_SESSION_QUERY);
    expect(parse("limit=abc&offset=-4&sort=task&dir=sideways")).toEqual(server.DEFAULT_SESSION_QUERY);
    expect(parse("limit=100000").limit).toBe(server.MAX_PAGE_SIZE);
    expect(parse("limit=0").limit).toBe(1);
    expect(parse("limit=2.5").limit).toBe(server.DEFAULT_PAGE_SIZE);
    expect(parse("offset=40").offset).toBe(40);
    expect(parse(`q=${"x".repeat(500)}`).q).toHaveLength(200);
    expect(parse("q=%20codex%20").q).toBe("codex");
  });

  it("round-trips through sessionPageSearch", () => {
    const query: server.SessionPageQuery = { limit: 25, offset: 50, sort: "regressions_count", dir: "asc", q: "a&b=c" };
    expect(server.parseSessionPageQuery(new URLSearchParams(server.sessionPageSearch(query)))).toEqual(query);
  });
});

describe("GET /api/sessions", () => {
  function call(repo: string, url: string, opts: { demo?: boolean } = {}): { status: number; body: unknown } {
    const out = { status: 0, body: "" };
    const res = {
      writeHead(status: number) {
        out.status = status;
        return res;
      },
      end(body: string) {
        out.body = body;
      },
    };
    const u = new URL(url, "http://127.0.0.1");
    handleApi(u.pathname, repo, res as never, { ...opts, query: u.searchParams });
    return { status: out.status, body: JSON.parse(out.body) as unknown };
  }

  it("serves one page with totals, sorted and filtered as requested", () => {
    const repo = seededRepo();
    const { status, body } = call(repo, "/api/sessions?limit=4&sort=lines_added&dir=desc&q=gem");
    expect(status).toBe(200);
    const page = body as server.SessionPage;
    expect(page.total).toBe(37);
    expect(page.matched).toBe(5);
    expect(page.sessions).toHaveLength(4);
    expect(page.sessions.every((s: SessionSummary) => s.agent_name === "gemini")).toBe(true);
    const added = page.sessions.map((s) => s.lines_added);
    expect(added).toEqual([...added].sort((a, b) => b - a));
  });

  it("pages the demo data the same way", () => {
    const repo = mkdtempSync(join(tmpdir(), "skry-paging-demo-"));
    dirs.push(repo);
    const page = call(repo, "/api/sessions?limit=3", { demo: true }).body as server.SessionPage;
    expect(page.sessions).toHaveLength(3);
    expect(page.total).toBeGreaterThan(3);
    expect(page.matched).toBe(page.total);
  });
});

describe("dashboard list paging", () => {
  const row = (id: string) => ({ id }) as SessionSummary;

  it("appending a page skips sessions already shown (a new session shifts offsets by one)", () => {
    const shown = [row("a"), row("b"), row("c")];
    expect(dashboard.appendPage(shown, [row("c"), row("d")]).map((s) => s.id)).toEqual(["a", "b", "c", "d"]);
    expect(dashboard.appendPage(shown, []).map((s) => s.id)).toEqual(["a", "b", "c"]);
  });

  it("a refresh reloads every row already shown, in pages the API accepts", () => {
    expect(dashboard.refreshPlan(0)).toEqual([{ offset: 0, limit: dashboard.DEFAULT_PAGE_SIZE }]);
    expect(dashboard.refreshPlan(100)).toEqual([{ offset: 0, limit: 100 }]);
    expect(dashboard.refreshPlan(250)).toEqual([{ offset: 0, limit: 250 }]);
    expect(dashboard.refreshPlan(1200)).toEqual([
      { offset: 0, limit: 500 },
      { offset: 500, limit: 500 },
      { offset: 1000, limit: 200 },
    ]);
  });
});
