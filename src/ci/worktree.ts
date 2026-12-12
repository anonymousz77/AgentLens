/**
 * Detached git worktrees used to run checks against a specific commit
 * (CI baselines, bisect probes, isolated watch baselines). The user's own
 * checkout is never touched.
 *
 * Dependency directories are linked from the main checkout instead of being
 * reinstalled. Those links are removed with `unlink` *before* the worktree is
 * deleted, so a recursive delete can never follow a link (a Windows junction
 * in particular) and wipe the user's real `node_modules` or virtualenv.
 */
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Dependency directories linked into worktrees when present in the checkout. */
export const LINKED_DEP_DIRS = ["node_modules", ".venv", "venv"] as const;

/**
 * Links created per worktree, kept in memory. Nothing is written inside the
 * worktree: its tree comes from a commit that may be untrusted (a PR), and a
 * planted symlink at a marker path could redirect such a write.
 */
const linkedByWorktree = new Map<string, string[]>();

function exists(p: string): boolean {
  try {
    fs.lstatSync(p); // does not follow links
    return true;
  } catch {
    return false;
  }
}

export function createWorktree(repoRoot: string, sha: string): string {
  const wtPath = path.join(os.tmpdir(), `skry-wt-${crypto.randomBytes(8).toString("hex")}`);

  execFileSync("git", ["worktree", "add", "--detach", wtPath, sha], {
    cwd: repoRoot,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const linked: string[] = [];
  for (const dir of LINKED_DEP_DIRS) {
    const src = path.join(repoRoot, dir);
    const dst = path.join(wtPath, dir);
    if (!fs.existsSync(src) || exists(dst)) continue;
    try {
      fs.symlinkSync(src, dst, process.platform === "win32" ? "junction" : "dir");
      linked.push(dir);
    } catch {
      // Linking is best-effort: checks that need the dependency fail visibly.
    }
  }
  linkedByWorktree.set(path.resolve(wtPath), linked);
  return wtPath;
}

/** Removes a link without ever recursing into its target. */
export function removeLink(linkPath: string): void {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(linkPath);
  } catch {
    return;
  }
  if (!st.isSymbolicLink()) return; // never delete a real directory here
  try {
    fs.unlinkSync(linkPath);
  } catch {
    // Windows directory junctions/symlinks are removed with rmdir (non-recursive).
    fs.rmdirSync(linkPath);
  }
}

export function removeWorktree(repoRoot: string, wtPath: string): void {
  // 1. Unlink dependency links first. Names come from our own record (or, if
  //    this process did not create the worktree, the fixed list); removeLink
  //    only ever unlinks symlinks/junctions and never recurses.
  const key = path.resolve(wtPath);
  const linked = linkedByWorktree.get(key) ?? [...LINKED_DEP_DIRS];
  linkedByWorktree.delete(key);
  for (const dir of linked) {
    if (!(LINKED_DEP_DIRS as readonly string[]).includes(dir)) continue;
    try {
      removeLink(path.join(wtPath, dir));
    } catch {
      // A link that cannot be removed means no recursive delete may run.
      return;
    }
  }

  // 2. Only now delete the worktree.
  try {
    execFileSync("git", ["worktree", "remove", wtPath, "--force"], {
      cwd: repoRoot,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch {
    // fall through to manual removal
  }
  try {
    if (fs.existsSync(wtPath)) fs.rmSync(wtPath, { recursive: true, force: true });
    execFileSync("git", ["worktree", "prune"], { cwd: repoRoot, stdio: "ignore" });
  } catch {
    // cleanup failure is non-fatal
  }
}
