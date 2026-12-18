/**
 * Detached git worktrees used to run checks against a specific commit
 * (CI baselines, bisect probes, isolated watch baselines). The user's own
 * checkout is never touched.
 *
 * Dependency directories are linked from the main checkout instead of being
 * reinstalled. Those links are removed with `unlink` *before* the worktree is
 * deleted, so a recursive delete can never follow a link (a Windows junction
 * in particular) and wipe the user's real `node_modules` or virtualenv.
 *
 * Installed dependencies can point back into the checkout itself: workspace
 * packages linked from `node_modules`, and Python packages installed in
 * editable mode (`pip install -e .`). Reusing them unchanged would make the
 * worktree import the checkout's current code instead of the commit under
 * test, so workspace links are re-pointed at the worktree's own packages and
 * the worktree's copies of editable import roots go first on PYTHONPATH.
 */
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveTrustedExecutable } from "../checks/exec";

/** Dependency directories linked into worktrees when present in the checkout. */
export const LINKED_DEP_DIRS = ["node_modules", ".venv", "venv"] as const;

interface WorktreeState {
  /** Links we created, relative to the worktree (unlinked before deletion). */
  links: string[];
  /** Import roots for checks run in this worktree, ahead of installed packages. */
  pythonPath: string[];
}

/**
 * Per-worktree state, kept in memory. Nothing is written to a path the
 * commit controls: its tree may be untrusted (a PR), and a planted symlink at
 * a marker path could redirect such a write.
 */
const stateByWorktree = new Map<string, WorktreeState>();

function exists(p: string): boolean {
  try {
    fs.lstatSync(p); // does not follow links
    return true;
  } catch {
    return false;
  }
}

function realOrNull(p: string): string | null {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return null;
  }
}

/** `child` relative to `root` when it lies strictly inside it, else null. */
function relInside(child: string, root: string): string | null {
  const rel = path.relative(root, child);
  if (rel === "" || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  return rel;
}

/** Location of `p` relative to the repository (lexically or after resolving links). */
function repoRelative(p: string, repoRoot: string): string | null {
  const roots = [path.resolve(repoRoot), realOrNull(repoRoot)].filter((r): r is string => r !== null);
  const forms = [path.resolve(p), realOrNull(p)].filter((r): r is string => r !== null);
  for (const form of forms) for (const root of roots) {
    const rel = relInside(form, root);
    if (rel !== null) return rel;
  }
  return null;
}

const isDepDir = (rel: string) => (LINKED_DEP_DIRS as readonly string[]).includes(rel.split(path.sep)[0] ?? "");

function linkDir(target: string, at: string): void {
  fs.symlinkSync(target, at, process.platform === "win32" ? "junction" : "dir");
}

/**
 * Entries of the checkout's node_modules (scoped packages expanded) that
 * resolve into the repository outside its dependency directories, i.e.
 * workspace packages. Empty when there are none.
 */
function workspaceLinks(repoRoot: string): Set<string> {
  const out = new Set<string>();
  const nm = path.join(repoRoot, "node_modules");
  const visit = (rel: string, depth: number) => {
    let names: string[];
    try {
      names = fs.readdirSync(path.join(nm, rel));
    } catch {
      return;
    }
    for (const name of names) {
      const entryRel = path.join(rel, name);
      const abs = path.join(nm, entryRel);
      let st: fs.Stats;
      try {
        st = fs.lstatSync(abs);
      } catch {
        continue;
      }
      if (depth === 0 && name.startsWith("@") && st.isDirectory()) {
        visit(entryRel, 1);
        continue;
      }
      if (!st.isSymbolicLink()) continue;
      const real = realOrNull(abs);
      const inRepo = real === null ? null : repoRelative(real, repoRoot);
      if (inRepo !== null && !isDepDir(inRepo)) out.add(entryRel);
    }
  };
  visit("", 0);
  return out;
}

/**
 * Builds wt/node_modules as a real directory of per-entry links: workspace
 * packages point at the worktree's own copy, everything else at the checkout.
 * Returns the links created (relative to the worktree).
 */
function linkNodeModulesPerEntry(repoRoot: string, wtPath: string, workspace: Set<string>): string[] {
  const links: string[] = [];
  const nm = path.join(repoRoot, "node_modules");
  const wtNm = path.join(wtPath, "node_modules");
  fs.mkdirSync(wtNm);
  const fill = (rel: string, depth: number) => {
    for (const name of fs.readdirSync(path.join(nm, rel))) {
      const entryRel = path.join(rel, name);
      const src = path.join(nm, entryRel);
      const dst = path.join(wtNm, entryRel);
      let st: fs.Stats;
      try {
        st = fs.lstatSync(src);
      } catch {
        continue;
      }
      try {
        if (depth === 0 && name.startsWith("@") && st.isDirectory() && !st.isSymbolicLink()) {
          fs.mkdirSync(dst);
          fill(entryRel, 1);
        } else if (workspace.has(entryRel)) {
          const inRepo = repoRelative(realOrNull(src) ?? src, repoRoot);
          if (inRepo === null) continue;
          linkDir(path.join(wtPath, inRepo), dst);
          links.push(path.join("node_modules", entryRel));
        } else if (fs.statSync(src).isDirectory()) {
          linkDir(src, dst);
          links.push(path.join("node_modules", entryRel));
        } else {
          fs.copyFileSync(src, dst); // lockfile metadata; Windows file links need privileges
        }
      } catch {
        // Best-effort, like whole-directory linking: a missing dependency fails visibly.
      }
    }
  };
  fill("", 0);
  return links;
}

/** Import roots listed by the editable installs in these site-packages directories. */
export function editableImportRoots(sitePackages: readonly string[]): string[] {
  const roots: string[] = [];
  const add = (p: string) => {
    if (!roots.includes(p)) roots.push(p);
  };
  for (const site of sitePackages) {
    let names: string[];
    try {
      names = fs.readdirSync(site).sort();
    } catch {
      continue;
    }
    // Path lines of .pth files go on sys.path at startup (pip/setuptools,
    // hatch, poetry, uv, legacy `setup.py develop`); `import` lines run code.
    for (const name of names.filter((n) => n.endsWith(".pth"))) {
      let text: string;
      try {
        text = fs.readFileSync(path.join(site, name), "utf8");
      } catch {
        continue;
      }
      for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        if (line === "" || line.startsWith("#") || /^import[\s\t]/.test(line)) continue;
        add(path.resolve(site, line));
      }
    }
    // setuptools' editable finder: MAPPING = {'pkg': '/repo/src/pkg', ...}.
    for (const name of names.filter((n) => /^__editable__.*_finder\.py$/.test(n))) {
      let text: string;
      try {
        text = fs.readFileSync(path.join(site, name), "utf8");
      } catch {
        continue;
      }
      const mapping = /^MAPPING\b[^=\n]*=\s*(\{[^\n]*\})/m.exec(text)?.[1] ?? "";
      for (const m of mapping.matchAll(/:\s*(['"])((?:\\.|(?!\1).)*)\1/g)) {
        const value = (m[2] ?? "").replace(/\\(.)/g, "$1");
        if (path.isAbsolute(value)) add(path.dirname(value));
      }
    }
  }
  return roots;
}

const sitePackagesCache = new Map<string, string[]>();

/** site-packages directories of the Python the checks will run (Python projects only). */
export function pythonSitePackages(repoRoot: string): string[] {
  const key = path.resolve(repoRoot);
  const cached = sitePackagesCache.get(key);
  if (cached) return cached;
  let dirs: string[] = [];
  if (["pyproject.toml", "setup.py", "setup.cfg"].some((f) => fs.existsSync(path.join(repoRoot, f)))) {
    const python = resolveTrustedExecutable("python", { cwd: repoRoot, env: process.env });
    if (python !== null) {
      const r = spawnSync(
        python,
        ["-I", "-c", "import json, site; print(json.dumps(site.getsitepackages() + [site.getusersitepackages()]))"],
        { cwd: os.tmpdir(), encoding: "utf8", timeout: 15_000, windowsHide: true }
      );
      try {
        const parsed: unknown = JSON.parse(r.stdout.trim().split(/\r?\n/).pop() ?? "[]");
        if (Array.isArray(parsed)) dirs = parsed.filter((d): d is string => typeof d === "string");
      } catch {
        // No usable Python: nothing to remap.
      }
    }
  }
  sitePackagesCache.set(key, dirs);
  return dirs;
}

export interface CreateWorktreeOptions {
  /** site-packages directories to scan for editable installs (default: ask the project's Python). */
  sitePackages?: readonly string[];
}

export function createWorktree(repoRoot: string, sha: string, opts: CreateWorktreeOptions = {}): string {
  const wtPath = path.join(os.tmpdir(), `skry-wt-${crypto.randomBytes(8).toString("hex")}`);

  execFileSync("git", ["worktree", "add", "--detach", wtPath, sha], {
    cwd: repoRoot,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });

  const links: string[] = [];
  for (const dir of LINKED_DEP_DIRS) {
    const src = path.join(repoRoot, dir);
    const dst = path.join(wtPath, dir);
    if (!fs.existsSync(src) || exists(dst)) continue;
    try {
      const workspace = dir === "node_modules" ? workspaceLinks(repoRoot) : new Set<string>();
      if (workspace.size > 0) {
        links.push(...linkNodeModulesPerEntry(repoRoot, wtPath, workspace));
      } else {
        linkDir(src, dst);
        links.push(dir);
      }
    } catch {
      // Linking is best-effort: checks that need the dependency fail visibly.
    }
  }

  // Editable installs of this repository: import the worktree's copy first.
  const pythonPath: string[] = [];
  for (const root of editableImportRoots(opts.sitePackages ?? pythonSitePackages(repoRoot))) {
    const rel = repoRelative(root, repoRoot);
    if (rel === null || isDepDir(rel)) continue;
    const mapped = path.join(wtPath, rel);
    if (!pythonPath.includes(mapped)) pythonPath.push(mapped);
  }

  stateByWorktree.set(path.resolve(wtPath), { links, pythonPath });
  return wtPath;
}

/** Environment adjustments for checks run inside a worktree made by createWorktree. */
export function worktreeEnv(wtPath: string): { pythonPath: string[] } {
  return { pythonPath: [...(stateByWorktree.get(path.resolve(wtPath))?.pythonPath ?? [])] };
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
  // 1. Unlink dependency links first. Paths come from our own record (or, if
  //    this process did not create the worktree, the fixed list); removeLink
  //    only ever unlinks symlinks/junctions and never recurses.
  const key = path.resolve(wtPath);
  const links = stateByWorktree.get(key)?.links ?? [...LINKED_DEP_DIRS];
  stateByWorktree.delete(key);
  for (const rel of links) {
    const normal = path.normalize(rel);
    if (!isDepDir(normal) || normal.split(path.sep).includes("..") || path.isAbsolute(normal)) continue;
    try {
      removeLink(path.join(wtPath, normal));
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
      windowsHide: true,
    });
  } catch {
    // fall through to manual removal
  }
  try {
    if (fs.existsSync(wtPath)) fs.rmSync(wtPath, { recursive: true, force: true });
    execFileSync("git", ["worktree", "prune"], { cwd: repoRoot, stdio: "ignore", windowsHide: true });
  } catch {
    // cleanup failure is non-fatal
  }
}
