import fs from "node:fs";
import path from "node:path";
import { DEFAULT_CONFIG } from "./types";
import { skryDir } from "./db/database";
import type { CiConfig, CostConfig, JudgeConfig, ScoringConfig } from "./types";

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
