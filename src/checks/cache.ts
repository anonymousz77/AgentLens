/**
 * Content-addressed check result cache (ADR-0006, ADR-0014).
 *
 * A result is stored under sha256(tree ‖ kind ‖ argv ‖ toolchain ‖ env), so
 * the key changes whenever anything the check can observe changes: tracked
 * and untracked files (the snapshot tree), the command, the toolchain and
 * installed dependencies, and the environment handed to the check.
 *
 * The cache never lives inside the checkout: a branch could otherwise commit
 * a forged cache that answers for its own tree. It sits in the user's cache
 * directory, one database per repository, and is never read or written in
 * CI, where the checkout is an untrusted pull request.
 */
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openSqlite, get, type Db } from "../db/driver";
import { editableImportRoots } from "../ci/worktree";

/** Bump when the stored shape or the key recipe changes. */
export const CACHE_FORMAT = 2;
/** Entries kept per repository (least recently used are pruned). */
export const CACHE_MAX_ENTRIES = 500;

export interface CachedRun {
  exitCode: number;
  output: string;
  runtime_ms: number;
}

/** True in CI or when the user disabled caching (`--no-cache`, SKRY_NO_CACHE=1). */
export function cacheDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return isSet(env["SKRY_NO_CACHE"]) || isCiEnvironment(env);
}

function isSet(v: string | undefined): boolean {
  return v !== undefined && v !== "" && v !== "0" && v.toLowerCase() !== "false";
}

/**
 * Variables CI systems set on their agents. Several (Azure Pipelines,
 * Jenkins, TeamCity) do not set `CI`, so it alone is not enough.
 */
const CI_MARKERS = [
  "CI",
  "GITHUB_ACTIONS",
  "GITLAB_CI",
  "TF_BUILD",
  "JENKINS_URL",
  "BUILDKITE",
  "TEAMCITY_VERSION",
  "CIRCLECI",
  "TRAVIS",
  "BITBUCKET_BUILD_NUMBER",
  "CODEBUILD_BUILD_ID",
  "DRONE",
  "APPVEYOR",
  "BUILD_BUILDID",
];

/** True on a CI agent (where the checkout may be an untrusted pull request). */
export function isCiEnvironment(env: NodeJS.ProcessEnv = process.env): boolean {
  return CI_MARKERS.some((k) => isSet(env[k]));
}

/** Root of Skry's per-user cache directory (never inside a repository). */
export function skryCacheRoot(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  // Empty or relative values are ignored (the XDG spec says so for
  // XDG_CACHE_HOME): resolved against the cwd they would land in the checkout.
  const isAbs = platform === "win32" ? path.win32.isAbsolute : path.posix.isAbsolute;
  const abs = (v: string | undefined): string | undefined => (v && isAbs(v) ? v : undefined);
  const explicit = abs(env["SKRY_CACHE_DIR"]);
  if (explicit) return path.resolve(explicit);
  const home = abs(env["HOME"]) ?? abs(env["USERPROFILE"]) ?? os.homedir();
  if (platform === "win32") {
    return path.join(abs(env["LOCALAPPDATA"]) ?? path.join(home, "AppData", "Local"), "skry", "cache");
  }
  if (platform === "darwin") return path.join(home, "Library", "Caches", "skry");
  return path.join(abs(env["XDG_CACHE_HOME"]) ?? path.join(home, ".cache"), "skry");
}

/**
 * Cache directory for one repository, shared by all its worktrees: keyed by
 * the canonical path of git's common directory.
 */
export function repoCacheDir(repoRoot: string, env: NodeJS.ProcessEnv = process.env): string {
  let identity = path.resolve(repoRoot);
  try {
    const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    }).trim();
    identity = fs.realpathSync.native(common);
  } catch {
    // Not a git repository: the directory itself is the identity.
  }
  if (process.platform === "win32") identity = identity.toLowerCase();
  const id = crypto.createHash("sha256").update(identity).digest("hex").slice(0, 16);
  return path.join(skryCacheRoot(env), "repos", id);
}

export interface CacheKeyParts {
  tree: string;
  /** Directory the check runs in, relative to the repository's top level ("" at the top). */
  dir: string;
  /**
   * Where the check runs: the developer's checkout (with its untracked,
   * ignored files such as generated sources) or a temporary worktree of the
   * commit alone. The two can disagree on the same tree.
   */
  context: "checkout" | "worktree";
  kind: string;
  argv: readonly string[];
  toolchain: string;
  env: NodeJS.ProcessEnv;
}

export function cacheKey(parts: CacheKeyParts): string {
  const env = Object.entries(parts.env)
    .filter((e): e is [string, string] => typeof e[1] === "string")
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return crypto
    .createHash("sha256")
    .update(JSON.stringify([CACHE_FORMAT, parts.tree, parts.dir, parts.context, parts.kind, parts.argv, parts.toolchain, env]))
    .digest("hex");
}

/** A small SQLite store of check runs, pruned LRU. */
export class CheckCache {
  private constructor(private readonly db: Db) {}

  static open(file: string): CheckCache {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const db = openSqlite(file);
    db.exec(
      "CREATE TABLE IF NOT EXISTS check_cache (" +
        " key TEXT PRIMARY KEY, kind TEXT NOT NULL, result_json TEXT NOT NULL," +
        " created_at INTEGER NOT NULL, last_used_at INTEGER NOT NULL)"
    );
    db.exec("CREATE INDEX IF NOT EXISTS check_cache_lru ON check_cache(last_used_at)");
    return new CheckCache(db);
  }

  get(key: string): CachedRun | null {
    const row = get<{ result_json: string }>(this.db, "SELECT result_json FROM check_cache WHERE key = ?", key);
    if (row === undefined) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.result_json);
    } catch {
      return null;
    }
    const r = parsed as Partial<CachedRun>;
    if (typeof r.exitCode !== "number" || typeof r.output !== "string" || typeof r.runtime_ms !== "number") return null;
    this.db.prepare("UPDATE check_cache SET last_used_at = ? WHERE key = ?").run(Date.now(), key);
    return { exitCode: r.exitCode, output: r.output, runtime_ms: r.runtime_ms };
  }

  put(key: string, kind: string, run: CachedRun, max: number = CACHE_MAX_ENTRIES): void {
    const now = Date.now();
    this.db
      .prepare(
        "INSERT INTO check_cache (key, kind, result_json, created_at, last_used_at) VALUES (?, ?, ?, ?, ?) " +
          "ON CONFLICT(key) DO UPDATE SET result_json = excluded.result_json, last_used_at = excluded.last_used_at"
      )
      .run(key, kind, JSON.stringify(run), now, now);
    this.db
      .prepare(
        "DELETE FROM check_cache WHERE key NOT IN " +
          "(SELECT key FROM check_cache ORDER BY last_used_at DESC, created_at DESC LIMIT ?)"
      )
      .run(max);
  }

  size(): number {
    return get<{ n: number }>(this.db, "SELECT COUNT(*) AS n FROM check_cache")?.n ?? 0;
  }

  close(): void {
    this.db.close();
  }
}

/** Opens the repository's cache, or null when caching is off or unavailable. */
export function openCheckCache(repoRoot: string, env: NodeJS.ProcessEnv = process.env): CheckCache | null {
  if (cacheDisabled(env)) return null;
  try {
    return CheckCache.open(path.join(repoCacheDir(repoRoot, env), "checks.db"));
  } catch {
    return null; // a broken cache must never break a check run
  }
}

// ─── Toolchain fingerprint ───────────────────────────────────────────────────

/** Install-state markers package managers rewrite on every install. */
const NODE_INSTALL_MARKERS = [".package-lock.json", ".modules.yaml", ".yarn-state.yml", ".yarn-integrity"];
const VENV_DIRS = [".venv", "venv"];
/** Untracked inputs that commonly change test results. */
const ENV_FILE = /^\.env(\..+)?$/;

function statSig(p: string): string {
  try {
    // Nanoseconds where the filesystem keeps them: two same-size edits within
    // one millisecond must still differ.
    const st = fs.statSync(p, { bigint: true });
    return `${st.size}:${st.mtimeNs}`;
  } catch {
    return "-";
  }
}

function fileHash(p: string): string {
  try {
    return crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
  } catch {
    return "-";
  }
}

function sortedNames(dir: string): string[] {
  try {
    return fs.readdirSync(dir).sort();
  } catch {
    return [];
  }
}

/** site-packages directories inside a virtualenv (POSIX and Windows layouts). */
function venvSitePackages(venv: string): string[] {
  const out: string[] = [];
  const win = path.join(venv, "Lib", "site-packages");
  if (fs.existsSync(win)) out.push(win);
  for (const name of sortedNames(path.join(venv, "lib"))) {
    const sp = path.join(venv, "lib", name, "site-packages");
    if (name.startsWith("python") && fs.existsSync(sp)) out.push(sp);
  }
  return out;
}

/** Files examined per out-of-repository source tree before giving up on caching it. */
const EXTERNAL_SCAN_LIMIT = 20_000;
const EXTERNAL_SKIP = new Set([".git", "node_modules", "__pycache__", ".venv", "venv", ".mypy_cache", ".pytest_cache"]);

function realpathOrNull(p: string): string | null {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return null;
  }
}

function isWithin(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Signature of a source tree outside the repository (a linked package or an
 * editable install): every file's path, size and mtime. Null for a tree too
 * large to scan, which turns the cache off for the run.
 */
function externalTreeSignature(dir: string, limit: number): string | null {
  const h = crypto.createHash("sha256");
  let files = 0;
  const walk = (abs: string, rel: string): boolean => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      return true;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      if (EXTERNAL_SKIP.has(e.name)) continue;
      const childAbs = path.join(abs, e.name);
      const childRel = rel === "" ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) {
        if (!walk(childAbs, childRel)) return false;
      } else {
        if (++files > limit) return false;
        h.update(`${childRel}:${statSig(childAbs)}\n`);
      }
    }
    return true;
  };
  return walk(dir, "") ? h.digest("hex") : null;
}

/**
 * Source trees the checks import from outside the repository: packages linked
 * into node_modules (`npm link`, `file:` dependencies outside the repo) and
 * editable Python installs of sibling projects. Installed packages (anything
 * under a node_modules or site-packages directory) are covered by the
 * install markers instead.
 */
function externalSourceRoots(
  nodeModulesDirs: readonly string[],
  roots: readonly string[],
  sitePackages: readonly string[]
): string[] {
  const realRoots = roots.map((r) => realpathOrNull(r) ?? path.resolve(r));
  const realSites = sitePackages.map((s) => realpathOrNull(s) ?? path.resolve(s));
  const managed = (p: string) =>
    p.split(path.sep).includes("node_modules") || realSites.some((s) => isWithin(p, s));
  const out = new Set<string>();
  const consider = (p: string) => {
    const real = realpathOrNull(p);
    if (real !== null && !realRoots.some((r) => isWithin(real, r)) && !managed(real)) out.add(real);
  };
  for (const dir of nodeModulesDirs) {
    const nm = path.join(dir, "node_modules");
    for (const name of sortedNames(nm)) {
      if (name.startsWith(".")) continue;
      const entries = name.startsWith("@") ? sortedNames(path.join(nm, name)).map((n) => path.join(nm, name, n)) : [path.join(nm, name)];
      for (const entry of entries) {
        try {
          if (fs.lstatSync(entry).isSymbolicLink()) consider(entry);
        } catch {
          // vanished while listing
        }
      }
    }
  }
  for (const r of editableImportRoots(sitePackages)) consider(r);
  return [...out].sort();
}

/**
 * Fingerprint of what the check runs with beyond the tree: the resolved
 * executables (the command and the runtime behind it), installed dependencies
 * (install markers, the set of installed Python distributions with their
 * versions), source trees imported from outside the repository (linked
 * packages, editable installs) and untracked `.env` files.
 *
 * Dependencies are read in `root` and every directory above it up to `upTo`
 * (the repository top level): a package of a monorepo resolves hoisted
 * dependencies from the top. Null when the result cannot be trusted to
 * describe the run: an external source tree too large to scan.
 */
export function toolchainFingerprint(
  root: string,
  opts: {
    executables: ReadonlyArray<string | null>;
    sitePackages?: readonly string[];
    /** Other checkouts of the same repository (the main checkout of a worktree): their sources count as in-repo. */
    repoRoots?: readonly string[];
    /** Repository top level, at or above `root`; defaults to `root`. */
    upTo?: string;
    /** Files an external source tree may hold before it is left unscanned (tests). */
    externalScanLimit?: number;
  }
): string | null {
  const h = crypto.createHash("sha256");
  for (const exe of opts.executables) h.update(`exe:${exe ?? "-"}:${exe ? statSig(exe) : "-"}\n`);
  const levels = dirsUpTo(root, opts.upTo ?? root);
  const sites: string[] = [...(opts.sitePackages ?? [])];
  for (const [i, dir] of levels.entries()) {
    const nm = path.join(dir, "node_modules");
    for (const marker of NODE_INSTALL_MARKERS) h.update(`nm${i}:${marker}:${fileHash(path.join(nm, marker))}\n`);
    // Every installed package's manifest: package managers without a marker
    // file above (Bun) still rewrite these on install.
    h.update(`nm-top${i}:${installedPackageSignatures(nm).join(",")}\n`);
    sites.push(...VENV_DIRS.flatMap((v) => venvSitePackages(path.join(dir, v))));
    for (const name of sortedNames(dir).filter((n) => ENV_FILE.test(n))) {
      h.update(`envfile${i}:${name}:${fileHash(path.join(dir, name))}\n`);
    }
  }
  // Real paths: a worktree's linked .venv must hash like the checkout's own.
  const realSites = [...new Set(sites.map((s) => realpathOrNull(s) ?? path.resolve(s)))].sort();
  for (const site of realSites) h.update(`site:${site}:${sortedNames(site).join(",")}\n`);
  const limit = opts.externalScanLimit ?? EXTERNAL_SCAN_LIMIT;
  for (const ext of externalSourceRoots(levels, [levels.at(-1) ?? root, ...(opts.repoRoots ?? [])], sites)) {
    const sig = externalTreeSignature(ext, limit);
    if (sig === null) return null;
    h.update(`external:${ext}:${sig}\n`);
  }
  return h.digest("hex");
}

/** `name:size:mtime` of each top-level package's package.json (scoped packages included). */
function installedPackageSignatures(nm: string): string[] {
  const out: string[] = [];
  for (const name of sortedNames(nm)) {
    if (name.startsWith(".")) {
      out.push(name);
      continue;
    }
    const pkgs = name.startsWith("@") ? sortedNames(path.join(nm, name)).map((n) => `${name}/${n}`) : [name];
    for (const pkg of pkgs) out.push(`${pkg}:${statSig(path.join(nm, pkg, "package.json"))}`);
  }
  return out;
}

/** `from`, then each parent up to and including `top` (just `from` if `top` is not above it). */
function dirsUpTo(from: string, top: string): string[] {
  const out = [path.resolve(from)];
  const end = path.resolve(top);
  if (!isWithin(out[0]!, end)) return out;
  // path.relative compares case-insensitively on Windows, where the working
  // directory and git's top level can differ in letter case.
  while (path.relative(end, out.at(-1)!) !== "") {
    const parent = path.dirname(out.at(-1)!);
    if (parent === out.at(-1)) break;
    out.push(parent);
  }
  return out;
}
