/**
 * Skry environment variables. `SKRY_<NAME>` is canonical; the AgentLens-era
 * `AGENTLENS_<NAME>` is still honoured as a fallback, with one deprecation
 * notice per variable per process (ADR-0002).
 */
export const ENV_VARS = {
  /** Default port for `skry dashboard` (overridden by --port). */
  DASHBOARD_PORT: "DASHBOARD_PORT",
  /** Default quiet period in seconds for `skry watch` (overridden by --quiet). */
  WATCH_QUIET: "WATCH_QUIET",
} as const;

export type EnvName = (typeof ENV_VARS)[keyof typeof ENV_VARS];

const warned = new Set<string>();

export function readEnv(
  name: EnvName,
  env: NodeJS.ProcessEnv = process.env,
  warn: (message: string) => void = (m) => process.stderr.write(`${m}\n`)
): string | undefined {
  const current = env[`SKRY_${name}`];
  if (current !== undefined && current !== "") return current;

  const legacy = env[`AGENTLENS_${name}`];
  if (legacy !== undefined && legacy !== "") {
    if (!warned.has(name)) {
      warned.add(name);
      warn(`skry: AGENTLENS_${name} is deprecated; rename it to SKRY_${name}.`);
    }
    return legacy;
  }
  return undefined;
}

/** Reads a positive integer variable; returns `fallback` when unset or invalid. */
export function readIntEnv(name: EnvName, fallback: number, env?: NodeJS.ProcessEnv): number {
  const raw = readEnv(name, env);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/** Test hook: forget which deprecation notices were already printed. */
export function resetEnvWarnings(): void {
  warned.clear();
}
