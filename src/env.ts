/**
 * Skry environment variables (all prefixed `SKRY_`). AgentLens never read any
 * environment variables, so there is no legacy name to fall back to.
 */
export const ENV_VARS = {
  /** Default port for `skry dashboard` (overridden by --port). */
  DASHBOARD_PORT: "DASHBOARD_PORT",
  /** Default quiet period in seconds for `skry watch` (overridden by --quiet). */
  WATCH_QUIET: "WATCH_QUIET",
} as const;

export type EnvName = (typeof ENV_VARS)[keyof typeof ENV_VARS];

export function readEnv(name: EnvName, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = env[`SKRY_${name}`];
  return value === undefined || value === "" ? undefined : value;
}

/** Reads a positive integer variable; returns `fallback` when unset or invalid. */
export function readIntEnv(name: EnvName, fallback: number, env?: NodeJS.ProcessEnv): number {
  const raw = readEnv(name, env);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}
