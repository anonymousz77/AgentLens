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
