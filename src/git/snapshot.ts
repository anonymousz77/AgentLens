import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { indexHasAssumeUnchanged } from "./indexFlags";

export function currentHead(repoRoot: string): string {
  return execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  }).trim();
}

export function assertGitRepo(repoRoot: string): void {
  try {
    execFileSync("git", ["rev-parse", "--git-dir"], {
      cwd: repoRoot,
      stdio: "ignore",
      windowsHide: true,
    });
  } catch {
    throw new Error("Not a git repository. Run git init first.");
  }
}

export interface SnapshotOptions {
  /** Top-level paths to leave out (e.g. dependency directories linked into a worktree). */
  exclude?: readonly string[];
  /**
   * Start from a copy of the user's index (default true). False starts from
   * an empty index and hashes every file; the snapshot benchmark uses it to
   * measure what seeding saves.
   */
  seed?: boolean;
}

/**
 * Commits the working tree (tracked and untracked, not ignored files) as a
 * dangling commit on top of HEAD, without touching the user's index, HEAD or
 * branches.
 *
 * The temporary index starts as a copy of the user's index, so `git add -A`
 * re-reads only files whose stat data changed instead of hashing the whole
 * tree. If that copy cannot be used, it starts empty (the result is the same,
 * only slower).
 */
const SNAPSHOT_IDENTITY: NodeJS.ProcessEnv = {
  GIT_AUTHOR_NAME: "skry",
  GIT_AUTHOR_EMAIL: "skry@localhost",
  GIT_COMMITTER_NAME: "skry",
  GIT_COMMITTER_EMAIL: "skry@localhost",
};

export function takeSnapshot(repoRoot: string, opts: SnapshotOptions = {}): string {
  return snapshotWithHead(repoRoot, opts).sha;
}

/**
 * A snapshot and the HEAD commit it was parented on (null before the first
 * commit), from the same `git rev-parse` call: hooks need both and every git
 * process costs tens of milliseconds on Windows.
 */
export function snapshotWithHead(repoRoot: string, opts: SnapshotOptions = {}): { sha: string; head: string | null } {
  const tmpIdx = path.join(os.tmpdir(), `skry-idx-${crypto.randomBytes(8).toString("hex")}`);

  const git = (args: string[], extraEnv?: NodeJS.ProcessEnv): string =>
    execFileSync("git", args, {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...extraEnv },
      // File listings of large repositories exceed the 1 MiB default.
      maxBuffer: 256 * 1024 * 1024,
      windowsHide: true,
    }).trim();

  const gitEnv: NodeJS.ProcessEnv = { GIT_INDEX_FILE: tmpIdx };
  // A snapshot records the files as they are: a user's core.safecrlf=true
  // would make `git add` refuse a file with mixed line endings, and the
  // default prints a warning per such file.
  const add = () => git(["-c", "core.safecrlf=false", "add", "-A"], gitEnv);

  try {
    const { indexPath, head } = locate(repoRoot);
    const seeded = opts.seed !== false && indexPath !== null && seedIndex(indexPath, tmpIdx);
    try {
      if (seeded) unassumeUnchanged(git, gitEnv, seeded);
      add();
    } catch (e) {
      if (!seeded) throw e;
      fs.rmSync(tmpIdx, { force: true });
      add();
    }
    // Dropped from the temporary index after the fact: an exclude pathspec
    // makes `git add` fail when the path is also gitignored.
    const excludes = (opts.exclude ?? []).map((p) => `:(top,literal)${p}`);
    if (excludes.length > 0) git(["rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", ...excludes], gitEnv);
    const treeSha = git(["write-tree"], gitEnv);
    // A fixed identity: snapshots are internal objects, and a machine without
    // user.name/user.email configured (a fresh CI runner) must still take them.
    const sha = git(["commit-tree", treeSha, ...(head ? ["-p", head] : []), "-m", "skry snapshot"], SNAPSHOT_IDENTITY);
    return { sha, head };
  } finally {
    try {
      fs.rmSync(tmpIdx, { force: true });
    } catch {
      // cleanup failure is non-fatal
    }
  }
}

/** The index file of this worktree, and the HEAD commit (null before the first commit), in one git call where possible. */
function locate(repoRoot: string): { indexPath: string | null; head: string | null } {
  const revParse = (args: string[]) =>
    execFileSync("git", ["rev-parse", ...args], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    })
      .trim()
      .split(/\r?\n/);
  const resolve = (rel: string | undefined) => (rel ? path.resolve(repoRoot, rel) : null);
  try {
    const [rel, head] = revParse(["--git-path", "index", "HEAD^{commit}"]);
    return { indexPath: resolve(rel), head: head ?? null };
  } catch {
    // No commit yet (HEAD does not resolve).
    try {
      return { indexPath: resolve(revParse(["--git-path", "index"])[0]), head: null };
    } catch {
      return { indexPath: null, head: null };
    }
  }
}

/**
 * Copies the user's index to `to`. Returns what the copy says about
 * assume-unchanged entries (true, false, or null when it cannot tell), or
 * false-y `undefined` when there is no usable index.
 */
function seedIndex(from: string, to: string): { marked: boolean | null } | undefined {
  try {
    const buf = fs.readFileSync(from);
    fs.writeFileSync(to, buf);
    // Git trusts an entry's stat data only if the file is older than the
    // index; the copy must keep the original's time or racily changed files
    // would be taken as clean.
    const st = fs.statSync(from);
    fs.utimesSync(to, st.atime, st.mtime);
    return { marked: indexHasAssumeUnchanged(buf) };
  } catch {
    return undefined;
  }
}

/**
 * Entries the user marked assume-unchanged are never re-read by `git add`;
 * the snapshot must see their real content, so the copy drops that mark.
 * Listing every entry is skipped when the index itself shows none is marked.
 */
function unassumeUnchanged(
  git: (args: string[], env?: NodeJS.ProcessEnv) => string,
  env: NodeJS.ProcessEnv,
  seeded: { marked: boolean | null }
): void {
  if (seeded.marked === false) return;
  // `ls-files -v` tags assume-unchanged entries with a lower-case letter.
  const marked = git(["ls-files", "-v", "-z"], env)
    .split("\0")
    .filter((l) => /^[a-z] /.test(l))
    .map((l) => l.slice(2));
  for (let i = 0; i < marked.length; i += 500) {
    git(["update-index", "--no-assume-unchanged", "--", ...marked.slice(i, i + 500)], env);
  }
}
