/**
 * Where the tools Skry runs keep their own caches (ADR-0014).
 *
 * Several tools reuse results from a cache that, by default, lives inside the
 * checkout (`.tsbuildinfo`, `.ruff_cache`, `.mypy_cache`, `.pytest_cache`,
 * a jest `cacheDirectory` set in repository config). A branch can commit a
 * forged cache there and hide failures. Skry therefore points every cache it
 * can control outside the checkout:
 *  - `isolated` (CI, `--no-cache`): a fresh scratch directory per run, or the
 *    tool's own cache switched off, so nothing from earlier runs is read;
 *  - `local`: Skry's per-repository cache directory, which no branch can write.
 *
 * Only the commands Skry detects are adjusted. A repository-defined script
 * (`npm test`) runs exactly as the repository wrote it.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { CommandSpec } from "./detect";

export type ToolCacheMode =
  | { kind: "isolated"; scratch: string }
  | { kind: "local"; dir: string; scratch: string };

const isPythonModule = (spec: CommandSpec, mod: string) =>
  spec.cmd === "python" && spec.args[0] === "-m" && spec.args[1] === mod;
const isNpx = (spec: CommandSpec, tool: string) => spec.cmd === "npx" && spec.args[0] === tool;

/**
 * Major version of the TypeScript that `npx tsc` resolves from `dir` (the
 * nearest node_modules/typescript up the tree), or null if none is installed.
 */
export function installedTypescriptMajor(dir: string): number | null {
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(d, "node_modules", "typescript", "package.json"), "utf8")) as { version?: unknown };
      const major = typeof pkg.version === "string" ? Number.parseInt(pkg.version, 10) : Number.NaN;
      return Number.isInteger(major) ? major : null;
    } catch {
      // not here; keep looking
    }
    if (path.dirname(d) === d) return null;
  }
}

/** The command with its tool cache redirected according to `mode`. */
export function withToolCachePolicy(
  spec: CommandSpec,
  mode: ToolCacheMode,
  cwd: string,
  opts: { typescriptMajor?: number | null } = {}
): CommandSpec {
  const add = (...extra: string[]): CommandSpec => ({ cmd: spec.cmd, args: [...spec.args, ...extra] });
  const local = mode.kind === "local" ? mode.dir : null;

  if (isNpx(spec, "tsc")) {
    // --incremental with an explicit build-info file works for plain and
    // composite projects alike (`--incremental false` is rejected for composite).
    // TypeScript before 4.0 rejects --incremental with --noEmit, so the
    // command is left as written there (and when no TypeScript is installed).
    const major = opts.typescriptMajor !== undefined ? opts.typescriptMajor : installedTypescriptMajor(cwd);
    if (major === null || major < 4) return spec;
    const id = crypto.createHash("sha256").update(path.resolve(cwd)).digest("hex").slice(0, 16);
    const file = local ? path.join(local, "tsc", `${id}.tsbuildinfo`) : path.join(mode.scratch, "tsc.tsbuildinfo");
    return add("--incremental", "--tsBuildInfoFile", file);
  }
  if (isNpx(spec, "jest")) {
    return local ? add("--cacheDirectory", path.join(local, "jest")) : add("--no-cache");
  }
  if (isPythonModule(spec, "ruff")) {
    return local ? add("--cache-dir", path.join(local, "ruff")) : add("--no-cache");
  }
  if (isPythonModule(spec, "mypy")) {
    return local
      ? add("--cache-dir", path.join(local, "mypy"))
      : add("--no-incremental", "--cache-dir", path.join(mode.scratch, "mypy"));
  }
  if (isPythonModule(spec, "pytest")) {
    // Always fresh: last-failed state (`--lf` in repository addopts) must not
    // shrink the suite Skry scores. A setup that disables the cache plugin
    // has no cache to redirect, and with --strict-config pytest would reject
    // the cache_dir option.
    if (pytestCacheDisabled(spec, cwd)) return spec;
    return add("-o", `cache_dir=${path.join(mode.scratch, "pytest")}`);
  }
  return spec;
}

/** Whether pytest's cache plugin is switched off on the command line, in PYTEST_ADDOPTS or in a config file. */
export function pytestCacheDisabled(spec: CommandSpec, cwd: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const off = /no:cacheprovider/;
  if (spec.args.some((a) => off.test(a)) || off.test(env["PYTEST_ADDOPTS"] ?? "")) return true;
  for (const file of ["pytest.ini", ".pytest.ini", "pyproject.toml", "tox.ini", "setup.cfg"]) {
    try {
      if (off.test(fs.readFileSync(path.join(cwd, file), "utf8"))) return true;
    } catch {
      // not there
    }
  }
  return false;
}
