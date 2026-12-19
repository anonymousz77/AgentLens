import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "./db/database";
import { getChecksByPhase } from "./db/sessions";
import { CheckCache } from "./checks/cache";
import { takeSnapshot, currentHead } from "./git/snapshot";
import {
  finalizeSession,
  openSessionFromPreBaseline,
  runChecks,
  runChecksAt,
  snapshotSessionEnd,
  type PreCheckResult,
} from "./pipeline";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let repo: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe", windowsHide: true }).toString().trim();

beforeEach(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), "skry-pipeline-"));
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  fs.writeFileSync(path.join(repo, "a.txt"), "1\n");
  fs.writeFileSync(path.join(repo, ".gitignore"), ".skry/\n"); // as `skry init` sets up
  git("add", ".");
  git("commit", "-qm", "init");
});
afterEach(() => {
  fs.rmSync(repo, { recursive: true, force: true });
});

const checks = (passed: number): PreCheckResult[] => [
  { kind: "test", passed, failed: 0, total: passed, coverage_pct: null, runtime_ms: 1, raw_output: "" },
];

describe("finalizeSession with a captured end state", () => {
  it("scores the tree as it was when the session ended, not edits made afterwards", async () => {
    const db = openDatabase(repo);
    try {
      const pre = { s0Sha: takeSnapshot(repo), headSha: currentHead(repo), checkResults: checks(1) };
      const handle = openSessionFromPreBaseline(db, repo, pre, "test");

      fs.writeFileSync(path.join(repo, "a.txt"), "1\n2\n"); // this session's edit
      const end = snapshotSessionEnd(repo);
      fs.writeFileSync(path.join(repo, "b.txt"), "next session\n"); // the next session starts editing

      const finalChecks = vi.fn(async () => checks(2));
      const result = await finalizeSession(repo, db, handle, undefined, { snapshot: end, finalChecks });

      expect(finalChecks).toHaveBeenCalledWith(end.s1Sha);
      expect(result.filesChanged).toBe(1);
      expect(result.linesAdded).toBe(1);
      expect(result.next.s0Sha).toBe(end.s1Sha);
      expect(result.next.checkResults).toEqual(checks(2));
      expect(getChecksByPhase(db, handle.sessionId, "final")[0]?.passed).toBe(2);
    } finally {
      db.close();
    }
  });
});

describe("runChecksAt", () => {
  it("checks a snapshot in a detached worktree and removes it afterwards", async () => {
    fs.writeFileSync(path.join(repo, "a.txt"), "dirty\n");
    const sha = takeSnapshot(repo);
    expect(await runChecksAt(repo, sha)).toEqual([]); // no checks detected in this repo
    expect(git("worktree", "list").split("\n")).toHaveLength(1);
    expect(fs.readFileSync(path.join(repo, "a.txt"), "utf8")).toBe("dirty\n");
  });
});

describe("check result cache (ADR-0006)", () => {
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const k of ["CI", "GITHUB_ACTIONS", "SKRY_NO_CACHE", "SKRY_CACHE_DIR"]) saved[k] = process.env[k];
    delete process.env["CI"];
    delete process.env["GITHUB_ACTIONS"];
    delete process.env["SKRY_NO_CACHE"];
    process.env["SKRY_CACHE_DIR"] = fs.mkdtempSync(path.join(os.tmpdir(), "skry-cache-dir-"));
    fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ scripts: { test: "node test.js" } }));
    fs.writeFileSync(path.join(repo, "test.js"), 'console.log("Tests  2 passed (2)")\n');
    git("add", ".");
    git("commit", "-qm", "tests");
  });
  afterEach(() => {
    fs.rmSync(process.env["SKRY_CACHE_DIR"]!, { recursive: true, force: true });
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("answers a tree it has already checked, and only that tree", async () => {
    const s0 = takeSnapshot(repo);
    expect((await runChecks(repo, { cacheAt: s0 }))[0]).toMatchObject({ passed: 2 });
    expect((await runChecks(repo, { cacheAt: s0 }))[0]).toMatchObject({ passed: 2, cached: true });

    fs.writeFileSync(path.join(repo, "test.js"), 'console.log("Tests  1 passed | 1 failed (2)"); process.exit(1)\n');
    const s1 = takeSnapshot(repo);
    const changed = await runChecks(repo, { cacheAt: s1 });
    expect(changed[0]).toMatchObject({ passed: 1, failed: 1 });
    expect(changed[0]?.cached).toBeUndefined();
  });

  it("reports the test command's exit code, fresh and from the cache, and stores it", async () => {
    fs.writeFileSync(path.join(repo, "test.js"), 'console.log("Tests  no tests"); process.exit(1)\n');
    const s0 = takeSnapshot(repo);
    const fresh = await runChecks(repo, { cacheAt: s0 });
    expect(fresh[0]).toMatchObject({ passed: 0, failed: 0, total: 0, exit_code: 1 });
    const cached = await runChecks(repo, { cacheAt: s0 });
    expect(cached[0]).toMatchObject({ total: 0, exit_code: 1, cached: true });

    const db = openDatabase(repo);
    try {
      const handle = openSessionFromPreBaseline(db, repo, { s0Sha: s0, headSha: currentHead(repo), checkResults: fresh }, "test");
      expect(getChecksByPhase(db, handle.sessionId, "baseline")[0]).toMatchObject({ total: 0, exit_code: 1 });
    } finally {
      db.close();
    }
  });

  it("shares results between the checkout and worktrees of the same tree", async () => {
    const head = git("rev-parse", "HEAD");
    await runChecksAt(repo, head);
    expect((await runChecksAt(repo, head))[0]).toMatchObject({ passed: 2, cached: true });
    expect((await runChecksAt(repo, head, { cacheRead: false }))[0]?.cached).toBeUndefined();
  });

  it("does not record results when files changed during the run", async () => {
    fs.writeFileSync(
      path.join(repo, "test.js"),
      'require("fs").appendFileSync("a.txt", "edited\\n"); console.log("Tests  2 passed (2)")\n'
    );
    const s0 = takeSnapshot(repo);
    await runChecks(repo, { cacheAt: s0 });
    fs.writeFileSync(path.join(repo, "a.txt"), "1\n"); // back to the snapshot's content
    expect((await runChecks(repo, { cacheAt: s0 }))[0]?.cached).toBeUndefined();
  });

  it("records worktree results when dependencies are linked into the worktree", async () => {
    fs.writeFileSync(path.join(repo, ".gitignore"), ".skry/\nnode_modules/\n");
    fs.mkdirSync(path.join(repo, "node_modules", "dep"), { recursive: true });
    fs.writeFileSync(path.join(repo, "node_modules", "dep", "index.js"), "module.exports = 1;\n");
    git("add", ".");
    git("commit", "-qm", "ignore deps");
    const head = git("rev-parse", "HEAD");
    expect((await runChecksAt(repo, head))[0]?.cached).toBeUndefined();
    expect((await runChecksAt(repo, head))[0]).toMatchObject({ passed: 2, cached: true });
  });

  it("does not record results the caller vetoes (files changed and reverted during the run)", async () => {
    const s0 = takeSnapshot(repo);
    await runChecks(repo, { cacheAt: s0, mayStore: async () => false });
    expect((await runChecks(repo, { cacheAt: s0 }))[0]?.cached).toBeUndefined();
    expect((await runChecks(repo, { cacheAt: s0 }))[0]?.cached).toBe(true);
    // Three full check runs; a loaded Windows runner took 75 s.
  }, 180_000);

  it("runs every check when the cache fails to read or write", async () => {
    const s0 = takeSnapshot(repo);
    const get = vi.spyOn(CheckCache.prototype, "get").mockImplementation(() => {
      throw new Error("database is locked");
    });
    const put = vi.spyOn(CheckCache.prototype, "put").mockImplementation(() => {
      throw new Error("database or disk is full");
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const results = await runChecks(repo, { cacheAt: s0 });
      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({ kind: "test", passed: 2 });
      expect(results[0]?.cached).toBeUndefined();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("check cache"));
    } finally {
      get.mockRestore();
      put.mockRestore();
      warn.mockRestore();
    }
  });

  it("does not fail a finished run when its scratch directory cannot be deleted yet", async () => {
    const realRm = fs.rmSync;
    const rm = vi.spyOn(fs, "rmSync").mockImplementation((p, o) => {
      if (String(p).includes("skry-run-")) throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
      return realRm(p, o);
    });
    try {
      const results = await runChecks(repo, { cacheAt: takeSnapshot(repo) });
      expect(results[0]).toMatchObject({ kind: "test", passed: 2 });
    } finally {
      rm.mockRestore();
    }
  });

  it("keeps results of different packages of a monorepo apart", async () => {
    for (const [pkg, passed] of [["a", 3], ["b", 5]] as const) {
      const dir = path.join(repo, "packages", pkg);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ scripts: { test: "node test.js" } }));
      fs.writeFileSync(path.join(dir, "test.js"), `console.log("Tests  ${passed} passed (${passed})")\n`);
    }
    git("add", ".");
    git("commit", "-qm", "packages");
    const s0 = takeSnapshot(repo);
    const a = path.join(repo, "packages", "a");
    const b = path.join(repo, "packages", "b");
    expect((await runChecks(a, { cacheAt: s0 }))[0]).toMatchObject({ passed: 3 });
    expect((await runChecks(b, { cacheAt: s0 }))[0]).toMatchObject({ passed: 5 });
    expect((await runChecks(b, { cacheAt: s0 }))[0]).toMatchObject({ passed: 5, cached: true });
  });

  it("does not store a result when the check changed the installed dependencies", async () => {
    fs.mkdirSync(path.join(repo, "node_modules"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".gitignore"), ".skry/\nnode_modules/\n");
    fs.writeFileSync(
      path.join(repo, "test.js"),
      `require("fs").writeFileSync("node_modules/.package-lock.json", String(Date.now()));\nconsole.log("Tests  1 passed (1)")\n`
    );
    git("add", ".");
    git("commit", "-qm", "installs during the test");
    const s0 = takeSnapshot(repo);
    await runChecks(repo, { cacheAt: s0 });
    expect((await runChecks(repo, { cacheAt: s0 }))[0]?.cached).toBeUndefined();
  });

  it("does not store a result when a file was edited during the run, even if it was changed back", async () => {
    fs.writeFileSync(
      path.join(repo, "test.js"),
      `const fs = require("fs"); const t = fs.readFileSync("test.js"); fs.writeFileSync("test.js", t);\nconsole.log("Tests  1 passed (1)")\n`
    );
    git("add", ".");
    git("commit", "-qm", "rewrites itself unchanged");
    const s0 = takeSnapshot(repo);
    await runChecks(repo, { cacheAt: s0 });
    expect((await runChecks(repo, { cacheAt: s0 }))[0]?.cached).toBeUndefined();
  });

  it("does not store a run killed from outside (signal, out of memory)", async () => {
    fs.writeFileSync(path.join(repo, "test.js"), `console.log("Tests  1 failed (1)"); process.exit(137);\n`);
    git("add", ".");
    git("commit", "-qm", "killed");
    const s0 = takeSnapshot(repo);
    await runChecks(repo, { cacheAt: s0 });
    expect((await runChecks(repo, { cacheAt: s0 }))[0]?.cached).toBeUndefined();
  });

  it("is bypassed with SKRY_NO_CACHE (--no-cache)", async () => {
    process.env["SKRY_NO_CACHE"] = "1";
    const s0 = takeSnapshot(repo);
    await runChecks(repo, { cacheAt: s0 });
    expect((await runChecks(repo, { cacheAt: s0 }))[0]?.cached).toBeUndefined();
  });
});

describe("skry run --agent aider", () => {
  it("keeps Aider's history out of the diff and stores the run's reported cost", async () => {
    const { trackAgent } = await import("./capture/agentRun");
    const { getUsageRows } = await import("./capture/usage");
    const { captureBaseline } = await import("./pipeline");
    const history = path.join(repo, ".aider.chat.history.md");
    fs.writeFileSync(history, "\n# aider chat started at 2026-12-17 09:00:00\n\n> Tokens: 1.0k sent, 10 received. Cost: $0.50 message, $0.50 session.  \n");
    const db = openDatabase(repo);
    try {
      const tracking = trackAgent("aider", { repoRoot: repo, cwd: repo, argv: ["aider", "--yes"], env: {} });
      const handle = await captureBaseline(repo, db, { agentName: "aider", exclude: tracking.exclude });
      await tracking.start();
      fs.writeFileSync(path.join(repo, "a.txt"), "1\n2\n");
      fs.appendFileSync(history, "\n# aider chat started at 2026-12-18 09:00:00\n\n> Main model: gpt-5.5 with diff edit format  \n> Tokens: 2.5k sent, 300 received. Cost: $0.02 message, $0.02 session.  \n");
      fs.writeFileSync(path.join(repo, ".aider.input.history"), "# 2026-12-18\n+fix it\n");
      fs.mkdirSync(path.join(repo, ".aider.tags.cache.v4"));
      fs.writeFileSync(path.join(repo, ".aider.tags.cache.v4", "cache.db"), "x");
      const result = await finalizeSession(repo, db, handle, undefined, {
        finalChecks: async () => [],
        exclude: tracking.exclude,
        usage: async (span) => ({ rows: await tracking.collect(span), agentIdentified: true }),
      });
      expect(result.filesChanged).toBe(1);
      expect(result.cost_source).toBe("reported");
      expect(result.cost_usd).toBe(0.02);
      expect(getUsageRows(db, handle.sessionId)).toMatchObject([{ source: "aider", model: "gpt-5.5", input_tokens: 2500, output_tokens: 300 }]);
    } finally {
      db.close();
    }
  });
});
