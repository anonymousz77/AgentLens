import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DEFAULT_CONFIG } from "./types";
import { skryDir } from "./db/database";
import type { ChecksConfig, CiConfig, CostConfig, JudgeConfig, ScoringConfig } from "./types";

/**
 * Where `.skry/config.json` is read from. In CI the working tree is the pull
 * request under test, so none of its config is trusted: settings come from a
 * trusted commit's committed config (the base commit; HEAD for a build with
 * no base), or the defaults when no such commit is known.
 */
export interface ConfigSource {
  /**
   * CI scoring. `workingTree`: a run on the developer's own machine, where the
   * working tree is trusted. Otherwise the config committed at `baseSha`, or
   * the defaults without one.
   */
  ci?: { baseSha?: string; workingTree?: boolean };
}

function readConfigDocument(repoRoot: string, source: ConfigSource = {}): unknown {
  if (source.ci && !source.ci.workingTree) {
    return source.ci.baseSha ? readCommittedConfig(repoRoot, source.ci.baseSha) : null;
  }
  return readJsonFile(path.join(skryDir(repoRoot), "config.json"));
}

/** Numeric fields of `section` that override `defaults` (finite numbers only). */
function numericOverrides<T extends object>(doc: unknown, section: string, defaults: T): T {
  const result = { ...defaults };
  const raw = typeof doc === "object" && doc !== null ? (doc as Record<string, unknown>)[section] : null;
  if (typeof raw !== "object" || raw === null) return result;
  const override = raw as Record<string, unknown>;
  for (const key of Object.keys(defaults)) {
    const val = override[key];
    if (typeof val === "number" && Number.isFinite(val)) (result as Record<string, unknown>)[key] = val;
  }
  return result;
}

export function loadScoringConfig(repoRoot: string, source: ConfigSource = {}): ScoringConfig {
  return numericOverrides(readConfigDocument(repoRoot, source), "scoring", DEFAULT_CONFIG.scoring);
}

export function loadCostConfig(repoRoot: string): CostConfig {
  const configPath = path.join(skryDir(repoRoot), "config.json");

  if (!fs.existsSync(configPath)) {
    return { ...DEFAULT_CONFIG.cost };
  }

  try {
    const raw = fs.readFileSync(configPath, "utf8");
    const parsed: unknown = JSON.parse(raw);

    if (typeof parsed !== "object" || parsed === null) {
      return { ...DEFAULT_CONFIG.cost };
    }

    const costOverride = (parsed as Record<string, unknown>)["cost"];

    if (typeof costOverride !== "object" || costOverride === null) {
      return { ...DEFAULT_CONFIG.cost };
    }

    const override = costOverride as Record<string, unknown>;
    const result: CostConfig = { ...DEFAULT_CONFIG.cost };

    for (const key of Object.keys(DEFAULT_CONFIG.cost) as Array<keyof CostConfig>) {
      const val = override[key];
      if (typeof val === "number" && isFinite(val)) {
        (result as unknown as Record<string, number>)[key] = val;
      }
    }

    return result;
  } catch {
    return { ...DEFAULT_CONFIG.cost };
  }
}

export function loadCiConfig(repoRoot: string, source: ConfigSource = {}): CiConfig {
  return numericOverrides(readConfigDocument(repoRoot, source), "ci", DEFAULT_CONFIG.ci);
}

export function loadJudgeConfig(repoRoot: string): JudgeConfig {
  const configPath = path.join(skryDir(repoRoot), "config.json");

  if (!fs.existsSync(configPath)) {
    return { ...DEFAULT_CONFIG.judge };
  }

  try {
    const raw = fs.readFileSync(configPath, "utf8");
    const parsed: unknown = JSON.parse(raw);

    if (typeof parsed !== "object" || parsed === null) {
      return { ...DEFAULT_CONFIG.judge };
    }

    const judgeOverride = (parsed as Record<string, unknown>)["judge"];

    if (typeof judgeOverride !== "object" || judgeOverride === null) {
      return { ...DEFAULT_CONFIG.judge };
    }

    const override = judgeOverride as Record<string, unknown>;
    const result: JudgeConfig = { ...DEFAULT_CONFIG.judge };

    const providerVal = override["provider"];
    const validProviders = ["none", "anthropic", "local", "mock"] as const;
    if (typeof providerVal === "string" && (validProviders as readonly string[]).includes(providerVal)) {
      result.provider = providerVal as JudgeConfig["provider"];
    }

    const modelVal = override["model"];
    if (typeof modelVal === "string" && modelVal.length > 0) {
      result.model = modelVal;
    }

    const baseURLVal = override["baseURL"];
    if (typeof baseURLVal === "string") {
      result.baseURL = baseURLVal;
    } else if (baseURLVal === null) {
      result.baseURL = null;
    }

    return result;
  } catch {
    return { ...DEFAULT_CONFIG.judge };
  }
}

/** Bounds on repository-supplied check settings (a PR can edit them). */
export const CHECK_LIMITS = { minTimeoutMs: 1_000, maxTimeoutMs: 30 * 60_000, maxConcurrency: 8 } as const;

export interface ChecksConfigOptions {
  /**
   * CI mode: the working tree is the pull request under test and is not
   * trusted, so its check settings are ignored. If `baseSha` is given, they
   * are read from the base commit's committed config instead.
   */
  ci?: { baseSha?: string };
}

/**
 * Check execution settings. Every value from repository config is clamped,
 * and `env_allow` can only extend the name allow-list (see EnvAllow in
 * src/checks/env.ts); trusted allow-listing uses SKRY_CHECKS_ENV_ALLOW.
 */
export function loadChecksConfig(repoRoot: string, opts: ChecksConfigOptions = {}): ChecksConfig {
  const out: ChecksConfig = { ...DEFAULT_CONFIG.checks, env_allow: [...DEFAULT_CONFIG.checks.env_allow] };
  const working = readChecksSection(readConfigDocument(repoRoot, { ci: opts.ci }));
  if (working !== null) {
    if (typeof working["timeout_ms"] === "number" && Number.isFinite(working["timeout_ms"])) {
      out.timeout_ms = Math.min(CHECK_LIMITS.maxTimeoutMs, Math.max(CHECK_LIMITS.minTimeoutMs, working["timeout_ms"]));
    }
    const c = working["concurrency"];
    if (c === null) out.concurrency = null;
    else if (typeof c === "number" && Number.isInteger(c) && c > 0) out.concurrency = Math.min(CHECK_LIMITS.maxConcurrency, c);
  }

  if (working !== null) out.env_allow = readAllow(working);
  return out;
}

function readJsonFile(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** `.skry/config.json` as committed at `sha` (trusted once merged), or null. */
/**
 * Whether the working tree's `.skry/config.json` says something other than
 * the config a CI run applies (the one committed at `sha`, or none).
 */
export function workingTreeConfigDiffers(repoRoot: string, sha: string | undefined): boolean {
  const working = readJsonFile(path.join(skryDir(repoRoot), "config.json"));
  if (working === null) return false;
  const applied = sha ? readCommittedConfig(repoRoot, sha) : null;
  return JSON.stringify(working) !== JSON.stringify(applied);
}

/** The config file's path relative to `repoRoot`, with forward slashes. */
function committedConfigPath(repoRoot: string): string {
  return path.relative(repoRoot, path.join(skryDir(repoRoot), "config.json")).split(path.sep).join("/");
}

function readCommittedConfig(repoRoot: string, sha: string): unknown {
  if (!/^[0-9a-f]{7,64}$/i.test(sha)) return null;
  try {
    return JSON.parse(
      // "./" is relative to repoRoot: the config of a monorepo package, or a
      // repository still on the legacy directory, is not at the top level.
      execFileSync("git", ["show", `${sha}:./${committedConfigPath(repoRoot)}`], {
        cwd: repoRoot,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      })
    );
  } catch {
    return null;
  }
}

function readChecksSection(parsed: unknown): Record<string, unknown> | null {
  const raw = (parsed as Record<string, unknown> | null)?.["checks"];
  return typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : null;
}

function readAllow(section: Record<string, unknown>): string[] {
  const env = section["env"];
  const allow = typeof env === "object" && env !== null ? (env as Record<string, unknown>)["allow"] : section["env_allow"];
  return Array.isArray(allow)
    ? allow.filter((x): x is string => typeof x === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(x))
    : [];
}
