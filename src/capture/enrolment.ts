/**
 * User-scope hook enrolment (docs/designs/capture.md §4.1, threat C8).
 *
 * A user-scope hook runs in every repository the agent opens, including a
 * fresh clone of someone else's project. It acts only in repositories listed
 * in `<Skry config dir>/enrolled.json`, a file outside every checkout: a
 * `.skry/` directory inside a clone never enrols anything.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeAtomic } from "./settingsFile";

/** Root of Skry's per-user configuration directory (never inside a repository). */
export function skryConfigRoot(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  // Empty or relative values are ignored: resolved against the cwd, they would
  // land inside whatever checkout a hook happens to run in.
  const isAbs = platform === "win32" ? path.win32.isAbsolute : path.posix.isAbsolute;
  const abs = (v: string | undefined): string | undefined => (v && isAbs(v) ? v : undefined);
  const explicit = abs(env["SKRY_CONFIG_DIR"]);
  if (explicit) return path.resolve(explicit);
  const home = abs(env["HOME"]) ?? abs(env["USERPROFILE"]) ?? os.homedir();
  if (platform === "win32") return path.join(abs(env["APPDATA"]) ?? path.join(home, "AppData", "Roaming"), "skry");
  if (platform === "darwin") return path.join(home, "Library", "Application Support", "skry");
  return path.join(abs(env["XDG_CONFIG_HOME"]) ?? path.join(home, ".config"), "skry");
}

/**
 * A repository's identity across its worktrees and path spellings: the real
 * path of git's common directory (lower-cased on Windows). Null outside git.
 */
export function repoIdentity(repoRoot: string): string | null {
  try {
    const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    }).trim();
    const real = fs.realpathSync.native(common);
    return process.platform === "win32" ? real.toLowerCase() : real;
  } catch {
    return null;
  }
}

interface EnrolmentFile {
  version: 1;
  repositories: Record<string, { path: string; enrolledAt: string }>;
  /**
   * Hook settings files that did not exist until `skry hooks install` wrote
   * them. Uninstall deletes such a file once it is an empty object again, and
   * never touches a file the user created.
   */
  createdFiles?: string[];
}

export function enrolmentFile(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(skryConfigRoot(env), "enrolled.json");
}

function read(file: string): EnrolmentFile {
  try {
    const doc = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<EnrolmentFile>;
    if (doc && typeof doc.repositories === "object" && doc.repositories !== null && !Array.isArray(doc.repositories)) {
      const created = Array.isArray(doc.createdFiles) ? doc.createdFiles.filter((f): f is string => typeof f === "string") : [];
      return { version: 1, repositories: doc.repositories, ...(created.length > 0 ? { createdFiles: created } : {}) };
    }
  } catch {
    // Missing or unreadable: nothing is enrolled.
  }
  return { version: 1, repositories: {} };
}

/** Atomic, symlink- and permission-preserving (./settingsFile.ts): never a half-written file. */
function write(file: string, doc: EnrolmentFile): void {
  writeAtomic(file, JSON.stringify(doc, null, 2) + "\n");
}

export function isEnrolled(repoRoot: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const id = repoIdentity(repoRoot);
  return id !== null && Object.prototype.hasOwnProperty.call(read(enrolmentFile(env)).repositories, id);
}

/** Enrols a repository; returns false when it is not a git repository. */
export function enrol(repoRoot: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const id = repoIdentity(repoRoot);
  if (id === null) return false;
  const file = enrolmentFile(env);
  const doc = read(file);
  if (!Object.prototype.hasOwnProperty.call(doc.repositories, id)) {
    doc.repositories[id] = { path: path.resolve(repoRoot), enrolledAt: new Date().toISOString() };
    write(file, doc);
  }
  return true;
}

/** Removes a repository; returns whether it was enrolled. */
export function unenrol(repoRoot: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const id = repoIdentity(repoRoot);
  if (id === null) return false;
  const file = enrolmentFile(env);
  const doc = read(file);
  if (!Object.prototype.hasOwnProperty.call(doc.repositories, id)) return false;
  delete doc.repositories[id];
  write(file, doc);
  return true;
}

/** One spelling per file: absolute, and case-folded where the file system ignores case. */
function fileKey(file: string): string {
  const abs = path.resolve(file);
  return process.platform === "win32" ? abs.toLowerCase() : abs;
}

/** Records that Skry created a hook settings file (see EnrolmentFile.createdFiles). */
export function recordCreatedFile(file: string, env: NodeJS.ProcessEnv = process.env): void {
  const store = enrolmentFile(env);
  const doc = read(store);
  const key = fileKey(file);
  const created = doc.createdFiles ?? [];
  if (created.includes(key)) return;
  write(store, { ...doc, createdFiles: [...created, key] });
}

/** Whether Skry created this hook settings file. */
export function isCreatedFile(file: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return (read(enrolmentFile(env)).createdFiles ?? []).includes(fileKey(file));
}

/** Forgets a created file (after deleting it, or when it no longer exists). */
export function forgetCreatedFile(file: string, env: NodeJS.ProcessEnv = process.env): void {
  const store = enrolmentFile(env);
  const doc = read(store);
  const key = fileKey(file);
  if (!(doc.createdFiles ?? []).includes(key)) return;
  const rest = (doc.createdFiles ?? []).filter((f) => f !== key);
  const { createdFiles: _drop, ...base } = doc;
  write(store, rest.length > 0 ? { ...base, createdFiles: rest } : base);
}
