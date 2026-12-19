/**
 * `skry hooks install | uninstall | status | unenrol` — the command-line side
 * of ../capture/install.ts.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import pc from "picocolors";
import { unenrol } from "../capture/enrolment";
import { installOtel, otelStatus, uninstallOtel, type OtelInstallResult, type OtelUninstallResult } from "../otel/settings";
import type { HookAgent } from "../capture/hookInput";
import {
  hooksStatus,
  installHooks,
  uninstallHooks,
  type Granularity,
  type InstallScope,
} from "../capture/install";

export interface HooksCommandOptions {
  agent?: string;
  scope?: string;
  granularity?: string;
  replaceLegacy?: boolean;
  /** Also point Claude Code's telemetry at `skry otel serve` (user settings). */
  otel?: boolean;
  otelPort?: string;
  json?: boolean;
}

function parseOtelPort(v: string | undefined): number | undefined {
  if (v === undefined) return undefined;
  if (!/^\d{1,5}$/.test(v) || Number(v) < 1 || Number(v) > 65535) throw new Error(`--otel-port must be a number from 1 to 65535, not ${v}`);
  return Number(v);
}

function repoRootOf(cwd: string): string {
  try {
    return path.resolve(
      execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true }).trim()
    );
  } catch {
    throw new Error("not inside a git repository");
  }
}

function parseAgent(v: string | undefined): HookAgent {
  const agent = v ?? "claude-code";
  if (agent !== "claude-code" && agent !== "cursor") throw new Error(`--agent must be claude-code or cursor, not ${agent}`);
  return agent;
}

function parseScope(v: string | undefined, agent: HookAgent): InstallScope {
  if (v === undefined) {
    if (agent === "cursor") throw new Error("Cursor has no per-machine repository hooks file: pass --scope project or --scope user");
    return "local";
  }
  if (v !== "local" && v !== "project" && v !== "user") throw new Error(`--scope must be local, project or user, not ${v}`);
  return v;
}

function parseGranularity(v: string | undefined): Granularity | undefined {
  if (v === undefined) return undefined;
  if (v !== "session" && v !== "turn") throw new Error(`--granularity must be session or turn, not ${v}`);
  return v;
}

/**
 * A local-scope install writes `.claude/settings.local.json` into the
 * checkout. It is kept out of snapshots (and so out of session diffs) through
 * the repository's own `info/exclude`, which is never committed.
 */
export function excludeLocalSettings(repoRoot: string): boolean {
  const rel = ".claude/settings.local.json";
  try {
    execFileSync("git", ["check-ignore", "-q", "--no-index", rel], { cwd: repoRoot, stdio: "ignore", windowsHide: true });
    return false; // already ignored
  } catch {
    /* exit 1: not ignored */
  }
  const file = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
  }).trim();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const before = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  fs.appendFileSync(file, `${before === "" || before.endsWith("\n") ? "" : "\n"}/${rel}\n`);
  return true;
}

export function runHooksInstall(cwd: string, opts: HooksCommandOptions): void {
  const repoRoot = repoRootOf(cwd);
  const agent = parseAgent(opts.agent);
  const scope = parseScope(opts.scope, agent);
  const granularity = parseGranularity(opts.granularity);
  const otelPort = parseOtelPort(opts.otelPort);
  if (opts.otel && agent !== "claude-code") throw new Error("--otel is for Claude Code; Cursor has no telemetry export");
  // Telemetry first: when it refuses, nothing has been written.
  const otel: OtelInstallResult | null = opts.otel ? installOtel({ repoRoot }, otelPort) : null;
  const result = installHooks({ repoRoot }, { agent, scope, granularity, replaceLegacy: opts.replaceLegacy });
  const excluded = agent === "claude-code" && scope === "local" ? excludeLocalSettings(repoRoot) : false;
  if (opts.json) {
    console.log(JSON.stringify({ ...result, excludedFromGit: excluded, otel }, null, 2));
    return;
  }
  console.log(
    pc.green(pc.bold(result.changed ? "✓ Hooks installed" : "✓ Hooks already up to date")) +
      `\n  ${pc.dim("file:")}   ${pc.cyan(result.file)}` +
      `\n  ${pc.dim("events:")} ${result.events.join(", ")}` +
      (result.granularity ? `\n  ${pc.dim("mode:")}   one Skry session per agent ${result.granularity}` : "")
  );
  if (!result.onPath) {
    console.log(notOnPathHint());
  }
  if (result.legacyFound > 0 && result.legacyRemoved === 0) {
    console.log(
      pc.yellow(`\n! Found ${result.legacyFound} older \`skry session end\` hook(s) from \`skry adapter claude-code\`.`) +
        `\n  Both would record sessions. Run ${pc.bold("skry hooks install --replace-legacy")} to remove the old one.`
    );
  }
  if (result.legacyRemoved > 0) console.log(pc.dim(`  removed ${result.legacyRemoved} older \`skry session end\` hook(s)`));
  if (otel !== null) {
    console.log(
      pc.green(pc.bold(otel.changed ? "\n✓ Telemetry export set up" : "\n✓ Telemetry export already set up")) +
        `\n  ${pc.dim("file:")}     ${pc.cyan(otel.file)}` +
        `\n  ${pc.dim("endpoint:")} ${otel.endpoint}` +
        `\n  Claude Code reads these variables only from user settings, so every Claude Code session on this machine` +
        `\n  exports to that address. Run ${pc.bold("skry otel serve")} while you work; without it the exports fail quietly.`
    );
  }
  if (scope === "user") console.log(pc.dim(`  this repository is enrolled; user-scope hooks do nothing in repositories that are not`));
  if (result.granularity === null) {
    console.log(pc.yellow(`\n! This repository is not initialised. Run ${pc.bold("skry init")} so the hooks have somewhere to record.`));
  }
}

export function runHooksUninstall(cwd: string, opts: HooksCommandOptions): void {
  const repoRoot = repoRootOf(cwd);
  const agent = parseAgent(opts.agent);
  const scope = parseScope(opts.scope, agent);
  const result = uninstallHooks({ repoRoot }, agent, scope);
  const otel: OtelUninstallResult | null = opts.otel ? uninstallOtel({ repoRoot }) : null;
  if (opts.json) {
    console.log(JSON.stringify({ ...result, otel }, null, 2));
    return;
  }
  console.log(
    result.removed > 0
      ? pc.green(pc.bold(`✓ Removed ${result.removed} Skry hook entr${result.removed === 1 ? "y" : "ies"}`)) + `\n  ${pc.dim("file:")} ${pc.cyan(result.file)}`
      : pc.dim(`No Skry hooks in ${result.file}`)
  );
  if (result.deleted) console.log(pc.dim("  deleted the file: Skry had created it, and nothing else was in it"));
  if (result.unenrolled) console.log(pc.dim("  this repository is no longer enrolled"));
  if (otel !== null) {
    console.log(
      otel.removed > 0
        ? pc.green(pc.bold(`✓ Removed ${otel.removed} telemetry variable${otel.removed === 1 ? "" : "s"}`)) + `\n  ${pc.dim("file:")} ${pc.cyan(otel.file ?? "")}`
        : pc.dim("No telemetry variables written by Skry")
    );
  }
}

export function runHooksUnenrol(cwd: string, opts: HooksCommandOptions): void {
  const removed = unenrol(repoRootOf(cwd));
  if (opts.json) console.log(JSON.stringify({ unenrolled: removed }));
  else console.log(removed ? pc.green("✓ Repository unenrolled: user-scope hooks now do nothing here") : pc.dim("This repository was not enrolled"));
}

export function runHooksStatus(cwd: string, opts: HooksCommandOptions): void {
  const repoRoot = repoRootOf(cwd);
  const status = hooksStatus({ repoRoot });
  const otel = otelStatus({ repoRoot });
  if (opts.json) {
    console.log(JSON.stringify({ ...status, otel }, null, 2));
    return;
  }
  console.log(pc.bold("Skry hooks") + `  ${pc.dim(status.repoRoot)}`);
  console.log(
    `  ${pc.dim("initialised:")} ${status.initialised ? "yes" : pc.yellow("no (run skry init)")}` +
      `   ${pc.dim("enrolled:")} ${status.enrolled ? "yes" : "no"}` +
      `   ${pc.dim("granularity:")} ${status.granularity}`
  );
  for (const s of status.scopes) {
    const state =
      s.error !== undefined
        ? pc.red(s.error)
        : s.events.length === 0
          ? pc.dim("not installed")
          : `${s.events.join(", ")}${s.commandResolves === false ? pc.red("  (command does not resolve)") : ""}`;
    console.log(`  ${(s.agent + " " + s.scope).padEnd(20)} ${state}`);
    if (s.scope === "user" && s.events.length > 0 && !status.enrolled) {
      console.log(pc.yellow(`  ${"".padEnd(20)} user-scope hooks are installed but this repository is not enrolled`));
    }
  }
  console.log(`  ${"claude-code otel".padEnd(20)} ${otel.endpoint !== null ? `exports to ${otel.endpoint} (${otel.file})` : pc.dim("not set up (skry hooks install --otel)")}`);
  for (const w of status.warnings) console.log(pc.yellow(`! ${w}`));
}

/**
 * Shown when the hooks had to call this copy of Skry by its full path. The
 * package is not on the npm registry yet, so the fix that works today is
 * `npm link` in a source checkout.
 */
export function notOnPathHint(): string {
  return (
    pc.yellow("\n! `skry` is not on PATH, so the hooks call this copy of Skry by its full path.") +
    "\n  Moving or rebuilding this copy, or clearing the npx cache, will break them; `skry hooks status` detects that." +
    `\n  For a stable command put skry on PATH: run ${pc.bold("npm link")} in a Skry checkout` +
    ` (or ${pc.bold("npm i -g skry")} once it is published), then run this again.`
  );
}
