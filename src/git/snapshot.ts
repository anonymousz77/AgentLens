import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function currentHead(repoRoot: string): string {
  return execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  }).trim();
}

export function assertGitRepo(repoRoot: string): void {
  try {
    execFileSync("git", ["rev-parse", "--git-dir"], {
      cwd: repoRoot,
      stdio: "ignore",
    });
  } catch {
    throw new Error("Not a git repository. Run git init first.");
  }
}

export interface SnapshotOptions {
  /** Top-level paths to leave out (e.g. dependency directories linked into a worktree). */
  exclude?: readonly string[];
}

export function takeSnapshot(repoRoot: string, opts: SnapshotOptions = {}): string {
  const tmpIdx = path.join(
    os.tmpdir(),
    `skry-idx-${crypto.randomBytes(8).toString("hex")}`
  );

  const git = (args: string[], extraEnv?: NodeJS.ProcessEnv): string =>
    execFileSync("git", args, {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...extraEnv },
    }).trim();

  const gitEnv: NodeJS.ProcessEnv = { GIT_INDEX_FILE: tmpIdx };

  try {
    git(["add", "-A"], gitEnv);
    // Dropped from the temporary index after the fact: an exclude pathspec
    // makes `git add` fail when the path is also gitignored.
    const excludes = (opts.exclude ?? []).map((p) => `:(top,literal)${p}`);
    if (excludes.length > 0) git(["rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", ...excludes], gitEnv);
    const treeSha = git(["write-tree"], gitEnv);
    const headSha = git(["rev-parse", "HEAD"]);
    const commitSha = git([
      "commit-tree",
      treeSha,
      "-p",
      headSha,
      "-m",
      "skry snapshot",
    ]);
    return commitSha;
  } finally {
    try {
      fs.rmSync(tmpIdx, { force: true });
    } catch {
      // cleanup failure is non-fatal
    }
  }
}
