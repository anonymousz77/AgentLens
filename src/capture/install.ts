/**
 * `skry hooks install | uninstall | status | unenrol`
 * (docs/designs/capture.md §4).
 *
 * Skry owns exactly the hook entries whose command is a Skry invocation
 * followed by `hook claude-code` or `hook cursor`. Install removes those and
 * adds the current ones, so it is idempotent; uninstall removes them and only
 * the containers that became empty because of that removal.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isInitialized, skryDir } from "../db/database";
import { enrol, forgetCreatedFile, isCreatedFile, isEnrolled, recordCreatedFile, unenrol } from "./enrolment";
import { editJsonFile, readJsonDocument, serialise, withFileLock, writeAtomic } from "./settingsFile";
import type { HookAgent } from "./hookInput";
import { readGranularity, type Granularity } from "./granularity";

export { readGranularity, type Granularity };

export type InstallScope = "local" | "project" | "user";

export const CLAUDE_EVENTS = ["SessionStart", "UserPromptSubmit", "Stop", "StopFailure", "SessionEnd"] as const;
export const CURSOR_EVENTS = ["sessionStart", "sessionEnd", "postToolUse", "postToolUseFailure"] as const;

/** Seconds. SessionEnd gets 1.5 s unless a hook asks for more; every Skry hook asks for the same. */
const HOOK_TIMEOUT_S = 10;

const OWNED = /\bhook\s+(?:claude-code|cursor)\b/;
const SKRY_PROGRAM = /(?:^|[\s"'/\\])skry(?:\.cmd|\.exe)?["']?\s+hook\s/i;
/** `skry session end` (or the pre-rename `agentlens session end`) from `skry adapter claude-code`. */
const LEGACY = /(?:^|[\s"'/\\])(?:skry|agentlens)(?:\.cmd)?["']?\s+session\s+end\b/i;

export interface InstallContext {
  repoRoot: string;
  env?: NodeJS.ProcessEnv;
  /** How the command is spelled; computed from PATH and the running CLI when absent. */
  program?: string;
  home?: string;
}

export function settingsPath(agent: HookAgent, scope: InstallScope, ctx: InstallContext): string {
  const env = ctx.env ?? process.env;
  const home = ctx.home ?? os.homedir();
  if (agent === "cursor") {
    if (scope === "local") throw new Error("Cursor has no per-machine repository hooks file: use --scope project or --scope user");
    return scope === "project" ? path.join(ctx.repoRoot, ".cursor", "hooks.json") : path.join(home, ".cursor", "hooks.json");
  }
  if (scope === "local") return path.join(ctx.repoRoot, ".claude", "settings.local.json");
  if (scope === "project") return path.join(ctx.repoRoot, ".claude", "settings.json");
  const configDir = env["CLAUDE_CONFIG_DIR"];
  return path.join(configDir && path.isAbsolute(configDir) ? configDir : path.join(home, ".claude"), "settings.json");
}

function quote(p: string): string {
  return `"${p.replace(/"/g, '\\"')}"`;
}

/** `skry` when it resolves on PATH; otherwise the quoted Node binary and CLI entry. */
export function resolveProgram(env: NodeJS.ProcessEnv = process.env, entry: string = process.argv[1] ?? ""): { program: string; onPath: boolean } {
  const dirs = (env["PATH"] ?? env["Path"] ?? "").split(path.delimiter).filter(Boolean);
  const names = process.platform === "win32" ? ["skry.cmd", "skry.exe", "skry"] : ["skry"];
  for (const dir of dirs) {
    for (const name of names) {
      try {
        if (fs.statSync(path.join(dir, name)).isFile()) return { program: "skry", onPath: true };
      } catch {
        /* not here */
      }
    }
  }
  return { program: `${quote(process.execPath)} ${quote(path.resolve(entry))}`, onPath: false };
}

export function hookCommand(program: string, agent: HookAgent, event: string, scope: InstallScope): string {
  return `${program} hook ${agent} ${event} --scope ${scope}`;
}

export function isSkryCommand(command: unknown): boolean {
  if (typeof command !== "string" || !OWNED.test(command)) return false;
  // `skry hook …`, or an absolute CLI path (`".../skry/dist/cli/index.js" hook …`).
  return SKRY_PROGRAM.test(command) || /skry/i.test(command.slice(0, command.search(OWNED)));
}

export function isLegacyCommand(command: unknown): boolean {
  return typeof command === "string" && LEGACY.test(command);
}

type Pred = (command: unknown) => boolean;

/** Removes matching Claude Code entries; drops only containers that this removal emptied. */
function removeClaudeEntries(settings: Record<string, unknown>, match: Pred): number {
  const hooks = settings["hooks"];
  if (typeof hooks !== "object" || hooks === null || Array.isArray(hooks)) return 0;
  const byEvent = hooks as Record<string, unknown>;
  let removed = 0;
  for (const event of Object.keys(byEvent)) {
    const groups = byEvent[event];
    if (!Array.isArray(groups)) continue;
    const kept: unknown[] = [];
    let eventRemoved = 0;
    for (const group of groups) {
      const inner = typeof group === "object" && group !== null ? (group as Record<string, unknown>)["hooks"] : undefined;
      if (!Array.isArray(inner)) {
        kept.push(group);
        continue;
      }
      const left = inner.filter((h) => !(typeof h === "object" && h !== null && match((h as Record<string, unknown>)["command"])));
      const n = inner.length - left.length;
      eventRemoved += n;
      if (n > 0 && left.length === 0) continue; // emptied by us
      if (n > 0) (group as Record<string, unknown>)["hooks"] = left;
      kept.push(group);
    }
    if (eventRemoved === 0) continue;
    removed += eventRemoved;
    if (kept.length === 0) delete byEvent[event];
    else byEvent[event] = kept;
  }
  if (removed > 0 && Object.keys(byEvent).length === 0) delete settings["hooks"];
  return removed;
}

function removeCursorEntries(doc: Record<string, unknown>, match: Pred): number {
  const hooks = doc["hooks"];
  if (typeof hooks !== "object" || hooks === null || Array.isArray(hooks)) return 0;
  const byEvent = hooks as Record<string, unknown>;
  let removed = 0;
  for (const event of Object.keys(byEvent)) {
    const entries = byEvent[event];
    if (!Array.isArray(entries)) continue;
    const left = entries.filter((h) => !(typeof h === "object" && h !== null && match((h as Record<string, unknown>)["command"])));
    const n = entries.length - left.length;
    if (n === 0) continue;
    removed += n;
    if (left.length === 0) delete byEvent[event];
    else byEvent[event] = left;
  }
  if (removed > 0 && Object.keys(byEvent).length === 0) {
    delete doc["hooks"];
    if (Object.keys(doc).length === 1 && doc["version"] === 1) delete doc["version"];
  }
  return removed;
}

function ensureObject(parent: Record<string, unknown>, key: string, file: string): Record<string, unknown> {
  const v = parent[key];
  if (v === undefined) {
    const created: Record<string, unknown> = {};
    parent[key] = created;
    return created;
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error(`${file}: "${key}" is not an object; nothing was changed`);
  return v as Record<string, unknown>;
}

function ensureArray(parent: Record<string, unknown>, key: string, file: string): unknown[] {
  const v = parent[key];
  if (v === undefined) {
    const created: unknown[] = [];
    parent[key] = created;
    return created;
  }
  if (!Array.isArray(v)) throw new Error(`${file}: hooks.${key} is not an array; nothing was changed`);
  return v;
}

export interface InstallOptions {
  agent: HookAgent;
  scope: InstallScope;
  granularity?: Granularity;
  replaceLegacy?: boolean;
}

export interface InstallResult {
  file: string;
  changed: boolean;
  events: string[];
  program: string;
  onPath: boolean;
  legacyFound: number;
  legacyRemoved: number;
  enrolled: boolean;
  granularity: Granularity | null;
}

/** Applies Skry's entries to an in-memory settings object. Exported for the round-trip property test. */
export function applyInstall(settings: Record<string, unknown>, agent: HookAgent, scope: InstallScope, program: string, file: string, replaceLegacy = false) {
  const legacyFound = agent === "claude-code" ? countMatching(settings, isLegacyCommand) : 0;
  const legacyRemoved = replaceLegacy && legacyFound > 0 ? removeClaudeEntries(settings, isLegacyCommand) : 0;
  if (agent === "claude-code") {
    removeClaudeEntries(settings, isSkryCommand);
    const hooks = ensureObject(settings, "hooks", file);
    for (const event of CLAUDE_EVENTS) {
      ensureArray(hooks, event, file).push({
        hooks: [{ type: "command", command: hookCommand(program, agent, event, scope), timeout: HOOK_TIMEOUT_S }],
      });
    }
  } else {
    removeCursorEntries(settings, isSkryCommand);
    if (settings["version"] === undefined) settings["version"] = 1;
    const hooks = ensureObject(settings, "hooks", file);
    for (const event of CURSOR_EVENTS) ensureArray(hooks, event, file).push({ command: hookCommand(program, agent, event, scope) });
  }
  return { legacyFound, legacyRemoved };
}

export function applyUninstall(settings: Record<string, unknown>, agent: HookAgent): number {
  return agent === "claude-code" ? removeClaudeEntries(settings, isSkryCommand) : removeCursorEntries(settings, isSkryCommand);
}

function countMatching(settings: Record<string, unknown>, match: Pred): number {
  return installedEntries(settings, match).length;
}

/** Commands of the entries `match` selects, Claude Code or Cursor layout. */
export function installedEntries(settings: Record<string, unknown>, match: Pred = isSkryCommand): { event: string; command: string }[] {
  const out: { event: string; command: string }[] = [];
  const hooks = settings["hooks"];
  if (typeof hooks !== "object" || hooks === null || Array.isArray(hooks)) return out;
  for (const [event, list] of Object.entries(hooks as Record<string, unknown>)) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item !== "object" || item === null) continue;
      const rec = item as Record<string, unknown>;
      const inner = Array.isArray(rec["hooks"]) ? (rec["hooks"] as unknown[]) : [rec];
      for (const h of inner) {
        const command = typeof h === "object" && h !== null ? (h as Record<string, unknown>)["command"] : undefined;
        if (typeof command === "string" && match(command)) out.push({ event, command });
      }
    }
  }
  return out;
}

const CONFIG_FILE = "config.json";

function writeGranularity(repoRoot: string, granularity: Granularity): void {
  const file = path.join(skryDir(repoRoot), CONFIG_FILE);
  withFileLock(file, () => {
    const doc = readJsonDocument(file);
    const hooks = ensureObject(doc.value, "hooks", file);
    if (hooks["granularity"] === granularity) return;
    hooks["granularity"] = granularity;
    writeAtomic(file, serialise(doc));
  });
}

export function installHooks(ctx: InstallContext, opts: InstallOptions): InstallResult {
  const file = settingsPath(opts.agent, opts.scope, ctx);
  const resolved = ctx.program !== undefined ? { program: ctx.program, onPath: ctx.program === "skry" } : resolveProgram(ctx.env);
  let legacy = { legacyFound: 0, legacyRemoved: 0 };
  const existed = fs.existsSync(file);
  const changed = editJsonFile(file, (settings) => {
    legacy = applyInstall(settings, opts.agent, opts.scope, resolved.program, file, opts.replaceLegacy);
    return true;
  });
  let granularity: Granularity | null = null;
  if (isInitialized(ctx.repoRoot)) {
    if (opts.granularity && opts.agent === "claude-code") writeGranularity(ctx.repoRoot, opts.granularity);
    granularity = readGranularity(ctx.repoRoot);
  }
  const enrolled = enrol(ctx.repoRoot, ctx.env);
  if (!existed && fs.existsSync(file)) recordCreatedFile(file, ctx.env);
  return {
    file,
    changed,
    events: [...(opts.agent === "claude-code" ? CLAUDE_EVENTS : CURSOR_EVENTS)],
    program: resolved.program,
    onPath: resolved.onPath,
    ...legacy,
    enrolled,
    granularity,
  };
}

export interface UninstallResult {
  file: string;
  removed: number;
  unenrolled: boolean;
  /** The file was deleted: install had created it, and it is an empty object again. */
  deleted: boolean;
}

export function uninstallHooks(ctx: InstallContext, agent: HookAgent, scope: InstallScope): UninstallResult {
  const file = settingsPath(agent, scope, ctx);
  let removed = 0;
  if (fs.existsSync(file)) {
    editJsonFile(file, (settings) => {
      removed = applyUninstall(settings, agent);
      return removed > 0;
    });
  }
  const deleted = removeIfCreatedAndEmpty(file, ctx.env);
  const unenrolled = scope === "user" ? unenrol(ctx.repoRoot, ctx.env) : false;
  return { file, removed, unenrolled, deleted };
}

/** Deletes a settings file Skry created once nothing but `{}` is left in it. */
function removeIfCreatedAndEmpty(file: string, env: NodeJS.ProcessEnv | undefined): boolean {
  if (!isCreatedFile(file, env)) return false;
  if (!fs.existsSync(file)) {
    forgetCreatedFile(file, env);
    return false;
  }
  // Under the same lock as every edit: a concurrent install cannot add hooks in between.
  const deleted = withFileLock(file, () => {
    try {
      if (Object.keys(readJsonDocument(file).value).length > 0) return false;
    } catch {
      return false; // not valid JSON any more: the user's to fix, never deleted
    }
    fs.rmSync(file, { force: true });
    return true;
  });
  if (deleted) forgetCreatedFile(file, env);
  return deleted;
}

export interface ScopeStatus {
  agent: HookAgent;
  scope: InstallScope;
  file: string;
  events: string[];
  commandResolves: boolean | null;
  legacy: number;
  error?: string;
}

export interface HooksStatus {
  repoRoot: string;
  initialised: boolean;
  enrolled: boolean;
  granularity: Granularity;
  scopes: ScopeStatus[];
  warnings: string[];
}

/** Whether an installed command still points at something that runs. */
export function commandResolves(command: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const quoted = [...command.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!.replace(/\\"/g, '"'));
  if (quoted.length >= 2 && command.startsWith('"')) return quoted.slice(0, 2).every((p) => fs.existsSync(p));
  if (/^skry(?:\.cmd)?\s/i.test(command)) return resolveProgram(env).onPath;
  return false;
}

export function hooksStatus(ctx: InstallContext): HooksStatus {
  const scopes: ScopeStatus[] = [];
  const pairs: [HookAgent, InstallScope][] = [
    ["claude-code", "local"],
    ["claude-code", "project"],
    ["claude-code", "user"],
    ["cursor", "project"],
    ["cursor", "user"],
  ];
  for (const [agent, scope] of pairs) {
    const file = settingsPath(agent, scope, ctx);
    const status: ScopeStatus = { agent, scope, file, events: [], commandResolves: null, legacy: 0 };
    try {
      const doc = readJsonDocument(file);
      const entries = installedEntries(doc.value);
      status.events = [...new Set(entries.map((e) => e.event))];
      if (entries.length > 0) status.commandResolves = entries.every((e) => commandResolves(e.command, ctx.env));
      if (agent === "claude-code") status.legacy = installedEntries(doc.value, isLegacyCommand).length;
    } catch (e) {
      status.error = (e as Error).message;
    }
    scopes.push(status);
  }
  const warnings: string[] = [];
  for (const agent of ["claude-code", "cursor"] as const) {
    const installed = scopes.filter((s) => s.agent === agent && s.events.length > 0).map((s) => s.scope);
    if (installed.length > 1) {
      warnings.push(`${agent} hooks are installed in ${installed.join(" and ")} scope: each event runs once per scope. Keep one.`);
    }
  }
  if (scopes.some((s) => s.legacy > 0)) {
    warnings.push("A `skry session end` hook from `skry adapter claude-code` is installed; `skry hooks install --replace-legacy` removes it.");
  }
  if (scopes.some((s) => s.commandResolves === false)) {
    warnings.push("An installed hook command no longer resolves (Skry moved or the npx cache was cleared); run `skry hooks install` again.");
  }
  return {
    repoRoot: ctx.repoRoot,
    initialised: isInitialized(ctx.repoRoot),
    enrolled: isEnrolled(ctx.repoRoot, ctx.env),
    granularity: readGranularity(ctx.repoRoot),
    scopes,
    warnings,
  };
}
