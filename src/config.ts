import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DEFAULT_CONFIG } from "./types";
import { skryDir } from "./db/database";
import type { ChecksConfig, CiConfig, CostConfig, JudgeConfig, ScoringConfig } from "./types";

export function loadScoringConfig(repoRoot: string): ScoringConfig {
  const configPath = path.join(skryDir(repoRoot), "config.json");

  if (!fs.existsSync(configPath)) {
    return { ...DEFAULT_CONFIG.scoring };
  }

  try {
    const raw = fs.readFileSync(configPath, "utf8");
    const parsed: unknown = JSON.parse(raw);

    if (typeof parsed !== "object" || parsed === null) {
      return { ...DEFAULT_CONFIG.scoring };
    }

    const asRecord = parsed as Record<string, unknown>;
    const scoringOverride = asRecord["scoring"];

    if (typeof scoringOverride !== "object" || scoringOverride === null) {
      return { ...DEFAULT_CONFIG.scoring };
    }

    const override = scoringOverride as Record<string, unknown>;
    const result: ScoringConfig = { ...DEFAULT_CONFIG.scoring };

    for (const key of Object.keys(DEFAULT_CONFIG.scoring) as Array<
      keyof ScoringConfig
    >) {
      const val = override[key];
      if (typeof val === "number" && isFinite(val)) {
        (result as unknown as Record<string, number>)[key] = val;
      }
    }

    return result;
  } catch {
    return { ...DEFAULT_CONFIG.scoring };
  }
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

export function loadCiConfig(repoRoot: string): CiConfig {
  const configPath = path.join(skryDir(repoRoot), "config.json");

  if (!fs.existsSync(configPath)) {
    return { ...DEFAULT_CONFIG.ci };
  }

  try {
    const raw = fs.readFileSync(configPath, "utf8");
    const parsed: unknown = JSON.parse(raw);

    if (typeof parsed !== "object" || parsed === null) {
      return { ...DEFAULT_CONFIG.ci };
    }

    const ciOverride = (parsed as Record<string, unknown>)["ci"];

    if (typeof ciOverride !== "object" || ciOverride === null) {
      return { ...DEFAULT_CONFIG.ci };
    }

    const override = ciOverride as Record<string, unknown>;
    const result: CiConfig = { ...DEFAULT_CONFIG.ci };

    for (const key of Object.keys(DEFAULT_CONFIG.ci) as Array<keyof CiConfig>) {
      const val = override[key];
      if (typeof val === "number" && isFinite(val)) {
        (result as unknown as Record<string, number>)[key] = val;
      }
    }

    return result;
  } catch {
    return { ...DEFAULT_CONFIG.ci };
  }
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
   * trusted, so its `checks.env.allow` is ignored. If `baseSha` is given, the
   * allow-list is read from the base commit's committed config instead.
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
  const working = readChecksSection(readJsonFile(path.join(skryDir(repoRoot), "config.json")));
  if (working !== null) {
    if (typeof working["timeout_ms"] === "number" && Number.isFinite(working["timeout_ms"])) {
      out.timeout_ms = Math.min(CHECK_LIMITS.maxTimeoutMs, Math.max(CHECK_LIMITS.minTimeoutMs, working["timeout_ms"]));
    }
    const c = working["concurrency"];
    if (c === null) out.concurrency = null;
    else if (typeof c === "number" && Number.isInteger(c) && c > 0) out.concurrency = Math.min(CHECK_LIMITS.maxConcurrency, c);
  }

  const allowSource = opts.ci
    ? opts.ci.baseSha
      ? readChecksSection(readCommittedConfig(repoRoot, opts.ci.baseSha))
      : null
    : working;
  if (allowSource !== null) out.env_allow = readAllow(allowSource);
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
function readCommittedConfig(repoRoot: string, sha: string): unknown {
  if (!/^[0-9a-f]{7,64}$/i.test(sha)) return null;
  try {
    return JSON.parse(
      execFileSync("git", ["show", `${sha}:.skry/config.json`], {
        cwd: repoRoot,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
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
