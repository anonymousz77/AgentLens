import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "./db/database";
import { getChecksByPhase } from "./db/sessions";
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
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe" }).toString().trim();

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

  it("is bypassed with SKRY_NO_CACHE (--no-cache)", async () => {
    process.env["SKRY_NO_CACHE"] = "1";
    const s0 = takeSnapshot(repo);
    await runChecks(repo, { cacheAt: s0 });
    expect((await runChecks(repo, { cacheAt: s0 }))[0]?.cached).toBeUndefined();
  });
});
