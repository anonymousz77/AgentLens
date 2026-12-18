/**
 * `skry hooks install --otel`: points Claude Code's OpenTelemetry export at
 * `skry otel serve` (docs/designs/capture.md §7.1).
 *
 * Where: Claude Code reads the telemetry variables only from the environment,
 * user settings and managed settings. Since 2.1.282 it ignores them in
 * project and local settings (except values that turn telemetry off), so the
 * block goes into user settings (`$CLAUDE_CONFIG_DIR/settings.json` or
 * `~/.claude/settings.json`), whatever scope the hooks use. It then applies to
 * every Claude Code session of this user, which is what a per-user receiver
 * expects; while the receiver is not running, Claude Code's exports fail
 * quietly.
 *
 * Never redirect someone else's telemetry: install refuses when any `OTEL_*`
 * or `CLAUDE_CODE_ENABLE_TELEMETRY` variable is already set in the
 * environment or in any settings file Claude Code merges (user, project,
 * local, and the file-based managed settings), other than the values Skry
 * itself wrote. Only variable names are reported, never values.
 *
 * What was written is recorded in `<Skry config dir>/otel-settings.json`;
 * uninstall removes exactly those keys while they still hold Skry's values,
 * and the `env` object when that removal emptied it.
 */
import fs from "node:fs";
import path from "node:path";
import { skryConfigRoot } from "../capture/enrolment";
import { settingsPath, type InstallContext } from "../capture/install";
import { editJsonFile, readJsonDocument, writeAtomic } from "../capture/settingsFile";
import { DEFAULT_OTEL_PORT } from "./port";

export function otelEnvBlock(port: number = DEFAULT_OTEL_PORT): Record<string, string> {
  return {
    CLAUDE_CODE_ENABLE_TELEMETRY: "1",
    OTEL_LOGS_EXPORTER: "otlp",
    OTEL_METRICS_EXPORTER: "otlp",
    OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
    OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${port}`,
  };
}

export function isTelemetryVariable(name: string): boolean {
  return name.startsWith("OTEL_") || name === "CLAUDE_CODE_ENABLE_TELEMETRY";
}

interface OtelState {
  file: string;
  values: Record<string, string>;
}

export interface OtelContext extends InstallContext {
  platform?: NodeJS.Platform;
  /** Directory of the file-based managed settings; default per platform. */
  managedDir?: string;
}

function stateFile(env: NodeJS.ProcessEnv | undefined): string {
  return path.join(skryConfigRoot(env), "otel-settings.json");
}

function readState(env: NodeJS.ProcessEnv | undefined): OtelState | null {
  try {
    const raw = JSON.parse(fs.readFileSync(stateFile(env), "utf8")) as Partial<OtelState>;
    if (typeof raw.file !== "string" || typeof raw.values !== "object" || raw.values === null) return null;
    return { file: raw.file, values: raw.values as Record<string, string> };
  } catch {
    return null;
  }
}

/** Claude Code's file-based managed settings directory (managed-settings docs). */
export function managedSettingsDir(platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") return "C:\\Program Files\\ClaudeCode";
  if (platform === "darwin") return "/Library/Application Support/ClaudeCode";
  return "/etc/claude-code";
}

function managedFiles(dir: string): string[] {
  const files = [path.join(dir, "managed-settings.json")];
  const drop = path.join(dir, "managed-settings.d");
  try {
    for (const name of fs.readdirSync(drop).sort()) if (name.endsWith(".json")) files.push(path.join(drop, name));
  } catch {
    /* no drop-in directory */
  }
  return files;
}

function envOf(file: string): Record<string, unknown> {
  try {
    const env = readJsonDocument(file).value["env"];
    return typeof env === "object" && env !== null && !Array.isArray(env) ? (env as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export interface Conflict {
  /** `environment`, or the settings file that sets it. */
  where: string;
  name: string;
}

/** Telemetry variables set by anyone but Skry, wherever Claude Code would read them. */
export function findConflicts(ctx: OtelContext): Conflict[] {
  const env = ctx.env ?? process.env;
  const state = readState(ctx.env);
  const userFile = settingsPath("claude-code", "user", ctx);
  const ours = (file: string | null, name: string, value: unknown) =>
    state !== null && (file === null || path.resolve(file) === path.resolve(state.file)) && state.values[name] === value;
  const out: Conflict[] = [];
  for (const [name, value] of Object.entries(env)) {
    // Claude Code exports its settings' env to the commands it runs, so Skry's own values may be here.
    if (isTelemetryVariable(name) && !ours(null, name, value)) out.push({ where: "environment", name });
  }
  const files = [
    userFile,
    settingsPath("claude-code", "project", ctx),
    settingsPath("claude-code", "local", ctx),
    ...managedFiles(ctx.managedDir ?? managedSettingsDir(ctx.platform)),
  ];
  for (const file of files) {
    for (const [name, value] of Object.entries(envOf(file))) {
      if (isTelemetryVariable(name) && !ours(file, name, value)) out.push({ where: file, name });
    }
  }
  return out;
}

export class OtelConflictError extends Error {
  constructor(readonly conflicts: Conflict[]) {
    super(
      "Claude Code telemetry is already configured, so Skry will not redirect it:\n" +
        conflicts.map((c) => `  ${c.name} in ${c.where}`).join("\n") +
        "\nRemove those variables, or keep your setup and run `skry otel serve` only if it already exports to it."
    );
  }
}

export interface OtelInstallResult {
  file: string;
  changed: boolean;
  endpoint: string;
}

export function installOtel(ctx: OtelContext, port: number = DEFAULT_OTEL_PORT): OtelInstallResult {
  const conflicts = findConflicts(ctx);
  if (conflicts.length > 0) throw new OtelConflictError(conflicts);
  const file = settingsPath("claude-code", "user", ctx);
  const block = otelEnvBlock(port);
  const changed = editJsonFile(file, (settings) => {
    const current = settings["env"];
    if (current !== undefined && (typeof current !== "object" || current === null || Array.isArray(current))) {
      throw new Error(`${file}: "env" is not an object; nothing was changed`);
    }
    const env = (current as Record<string, unknown> | undefined) ?? {};
    settings["env"] = env;
    for (const [k, v] of Object.entries(block)) env[k] = v;
    return true;
  });
  const sf = stateFile(ctx.env);
  fs.mkdirSync(path.dirname(sf), { recursive: true });
  writeAtomic(sf, JSON.stringify({ file, values: block }, null, 2) + "\n");
  return { file, changed, endpoint: block["OTEL_EXPORTER_OTLP_ENDPOINT"]! };
}

export interface OtelUninstallResult {
  file: string | null;
  removed: number;
}

export function uninstallOtel(ctx: OtelContext): OtelUninstallResult {
  const state = readState(ctx.env);
  if (state === null) return { file: null, removed: 0 };
  let removed = 0;
  if (fs.existsSync(state.file)) {
    editJsonFile(state.file, (settings) => {
      const env = settings["env"];
      if (typeof env !== "object" || env === null || Array.isArray(env)) return false;
      const e = env as Record<string, unknown>;
      for (const [k, v] of Object.entries(state.values)) {
        if (e[k] === v) {
          delete e[k];
          removed++;
        }
      }
      if (removed > 0 && Object.keys(e).length === 0) delete settings["env"];
      return removed > 0;
    });
  }
  fs.rmSync(stateFile(ctx.env), { force: true });
  return { file: state.file, removed };
}

export interface OtelStatus {
  /** The settings file Skry wrote, when it still holds Skry's endpoint. */
  file: string | null;
  endpoint: string | null;
  port: number | null;
}

export function otelStatus(ctx: OtelContext): OtelStatus {
  const state = readState(ctx.env);
  if (state === null) return { file: null, endpoint: null, port: null };
  const endpoint = envOf(state.file)["OTEL_EXPORTER_OTLP_ENDPOINT"];
  if (typeof endpoint !== "string" || endpoint !== state.values["OTEL_EXPORTER_OTLP_ENDPOINT"]) return { file: null, endpoint: null, port: null };
  const port = Number(/:(\d+)$/.exec(endpoint)?.[1]);
  return { file: state.file, endpoint, port: Number.isFinite(port) ? port : null };
}
