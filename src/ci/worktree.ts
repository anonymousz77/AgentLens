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

const LINKS_MARKER = ".skry-linked-deps";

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
    if (!fs.existsSync(src) || fs.existsSync(dst)) continue;
    try {
      fs.symlinkSync(src, dst, process.platform === "win32" ? "junction" : "dir");
      linked.push(dir);
    } catch {
      // Linking is best-effort: checks that need the dependency fail visibly.
    }
  }
  // Record what was linked so removal unlinks exactly these, nothing else.
  fs.writeFileSync(path.join(wtPath, LINKS_MARKER), JSON.stringify(linked));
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
  // 1. Unlink dependency links first.
  let linked: string[] = [...LINKED_DEP_DIRS];
  try {
    linked = JSON.parse(fs.readFileSync(path.join(wtPath, LINKS_MARKER), "utf8")) as string[];
  } catch {
    /* marker missing: check every known name */
  }
  for (const dir of linked) {
    try {
      removeLink(path.join(wtPath, dir));
    } catch {
      // A link that cannot be removed means no recursive delete may run.
      return;
    }
  }
  fs.rmSync(path.join(wtPath, LINKS_MARKER), { force: true });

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
