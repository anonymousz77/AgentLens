import path from "node:path";
import { buildCheckEnv, trustedAllowFromEnv } from "./env";
import { execCheck, type ExecResult, type Leader } from "./exec";
import type { CommandSpec } from "./detect";
import type { ChecksConfig } from "../types";

export interface RunResult extends ExecResult {
  /** Environment variable names withheld from the check (never values). */
  withheldEnv: string[];
}

/** The environment a check runs with, and the names withheld from it. */
export function checkEnv(
  cfg: Pick<ChecksConfig, "env_allow">,
  extra: { pythonPath?: readonly string[] } = {}
): { env: NodeJS.ProcessEnv; stripped: string[] } {
  const { env, stripped } = buildCheckEnv(process.env, { trusted: trustedAllowFromEnv(), repo: cfg.env_allow });
  if (extra.pythonPath && extra.pythonPath.length > 0) {
    // Worktree runs: the commit's own code shadows editable installs of the checkout.
    env["PYTHONPATH"] = [...extra.pythonPath, env["PYTHONPATH"]].filter((p) => p).join(path.delimiter);
  }
  return { env, stripped };
}

/**
 * Runs one detected check under Skry's execution policy (ADR-0005): no shell,
 * credentials withheld, timeout, cancellation and process-tree cleanup.
 */
export async function runCommand(
  spec: CommandSpec,
  cwd: string,
  cfg: Pick<ChecksConfig, "timeout_ms" | "env_allow">,
  signal?: AbortSignal,
  deferReap?: (leader: Leader) => void,
  extra: { pythonPath?: readonly string[] } = {}
): Promise<RunResult> {
  const { env, stripped } = checkEnv(cfg, extra);
  const res = await execCheck(spec, { cwd, env, timeoutMs: cfg.timeout_ms, signal, deferReap });
  let output = res.output;
  if (res.exitCode !== 0 && stripped.length > 0) {
    output +=
      `\n[skry] withheld from this check: ${stripped.join(", ")}` +
      `\n[skry] if a test needs one, export SKRY_CHECKS_ENV_ALLOW=NAME before running skry` +
      ` (repository config cannot allow credential-looking names)\n`;
  }
  return { ...res, output, withheldEnv: stripped };
}
