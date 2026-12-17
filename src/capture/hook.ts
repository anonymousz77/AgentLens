/**
 * `skry hook <agent> <event> --scope <scope>` (docs/designs/capture.md §5.1).
 *
 * Runs inside the agent's turn, so it must be fast and must never fail the
 * agent: every error is caught, logged as a code, and the process exits 0
 * with empty stdout. It writes snapshots and session rows only; checks run in
 * the detached worker (./worker.ts).
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { Readable } from "node:stream";
import { openSqlite, get, type Db } from "../db/driver";
import { DB_FILENAME, LEGACY_DIR, SKRY_DIR } from "../db/paths";
import { SCHEMA_VERSION } from "../db/schema";
import { snapshotWithHead } from "../git/snapshot";
import { isEnrolled } from "./enrolment";
import { HookInputError, parseHookInput, readLimited, type HookAgent, type HookInput } from "./hookInput";
import { closeHookSession, openHookSession, recordCaptureEvent } from "./store";
import { logHook } from "./log";
import { spawnWorker } from "./spawn";

export { logHook } from "./log";

export type HookScope = "user" | "project" | "local";

/** Events that open or close a session; the others are only recorded. */
const OPENS: Record<HookAgent, readonly string[]> = { "claude-code": ["SessionStart"], cursor: ["sessionStart"] };
const CLOSES: Record<HookAgent, readonly string[]> = { "claude-code": ["SessionEnd"], cursor: ["sessionEnd"] };

export interface HookOutcome {
  /** What happened, for tests and the log: never input text. */
  result: string;
}

/**
 * The repository containing `cwd`: the nearest directory with a `.git` entry
 * (a directory, or a file in a linked worktree or submodule). Found on the
 * file system, since a git process costs tens of milliseconds on Windows;
 * git itself answers when the environment points it elsewhere.
 */
export function findRepoRoot(cwd: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (env["GIT_DIR"] || env["GIT_WORK_TREE"]) return gitTopLevel(cwd);
  let dir = path.resolve(cwd);
  for (;;) {
    if (fs.existsSync(path.join(dir, ".git"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function gitTopLevel(cwd: string): string | null {
  try {
    // git prints forward slashes on Windows; sessions store the native path.
    return path.resolve(
      execFileSync("git", ["rev-parse", "--show-toplevel"], {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      }).trim()
    );
  } catch {
    return null;
  }
}

type DbOpen = { db: Db } | { skip: "not-initialised" | "needs-migration" };

/**
 * Opens the repository database without migrating it or writing anything
 * schema-related: a database that needs migration is left for the next
 * ordinary `skry` command.
 */
export function openHookDatabase(repoRoot: string): DbOpen {
  const dbFile = path.join(repoRoot, SKRY_DIR, DB_FILENAME);
  if (!fs.existsSync(dbFile)) {
    return fs.existsSync(path.join(repoRoot, LEGACY_DIR)) ? { skip: "needs-migration" } : { skip: "not-initialised" };
  }
  const db = openSqlite(dbFile);
  try {
    const v = get<{ value: string }>(db, "SELECT value FROM meta WHERE key = 'schema_version'");
    if (v === undefined || Number(v.value) < SCHEMA_VERSION) {
      db.close();
      return { skip: "needs-migration" };
    }
  } catch {
    db.close();
    return { skip: "needs-migration" };
  }
  return { db };
}

/** Handles one parsed event against a repository; the caller catches everything. */
export function handleHookEvent(
  input: HookInput,
  scope: HookScope,
  opts: { env?: NodeJS.ProcessEnv; startWorker?: (repoRoot: string) => void } = {}
): HookOutcome & { repoRoot: string | null } {
  const cwd = input.cwd ?? process.cwd();
  const repoRoot = findRepoRoot(cwd, opts.env);
  if (repoRoot === null) return { result: "not-a-repository", repoRoot: null };
  if (scope === "user" && !isEnrolled(repoRoot, opts.env)) return { result: "not-enrolled", repoRoot };
  const opened = openHookDatabase(repoRoot);
  if ("skip" in opened) return { result: opened.skip, repoRoot };
  const { db } = opened;
  const startWorker = opts.startWorker ?? ((root: string) => spawnWorker(root));
  try {
    recordCaptureEvent(db, input.agent, input.agentSessionId, input.event);
    if (OPENS[input.agent].includes(input.event)) {
      // The snapshot comes first: everything after it is one transaction.
      const snap = snapshotWithHead(repoRoot);
      const out = openHookSession(db, {
        repoRoot,
        dataDir: path.join(repoRoot, SKRY_DIR),
        source: input.agent,
        agentSessionId: input.agentSessionId,
        transcriptPath: input.transcriptPath,
        s0Sha: snap.sha,
        headSha: snap.head,
      });
      if (out.action === "opened") startWorker(repoRoot);
      return { result: out.action, repoRoot };
    }
    if (CLOSES[input.agent].includes(input.event)) {
      const snap = snapshotWithHead(repoRoot);
      const out = closeHookSession(db, {
        repoRoot,
        source: input.agent,
        agentSessionId: input.agentSessionId,
        s1Sha: snap.sha,
        headSha: snap.head,
        reason: input.reason,
        transcriptPath: input.transcriptPath,
      });
      if (out.action !== "none") startWorker(repoRoot);
      return { result: out.action, repoRoot };
    }
    return { result: "recorded", repoRoot };
  } finally {
    db.close();
  }
}

function isAgent(v: string | undefined): v is HookAgent {
  return v === "claude-code" || v === "cursor";
}

function isScope(v: string | undefined): v is HookScope {
  return v === "user" || v === "project" || v === "local";
}

/**
 * Entry for `skry hook <agent> <event> --scope <scope>`. Always resolves; the
 * caller exits 0 whatever happens.
 */
export async function runHook(argv: readonly string[], stdin: Readable): Promise<HookOutcome> {
  const [agent, event] = argv;
  const scopeAt = argv.indexOf("--scope");
  const scope = scopeAt >= 0 ? argv[scopeAt + 1] : "project";
  let repoRoot: string | null = null;
  try {
    if (!isAgent(agent) || typeof event !== "string" || !/^[A-Za-z]{1,64}$/.test(event) || !isScope(scope)) {
      return { result: "bad-arguments" };
    }
    const raw = await readLimited(stdin);
    const input = parseHookInput(agent, event, raw);
    const out = handleHookEvent(input, scope);
    repoRoot = out.repoRoot;
    if (out.result === "needs-migration") logHook(repoRoot, `${agent} ${event} needs-migration`);
    return { result: out.result };
  } catch (e) {
    const code = e instanceof HookInputError ? e.code : "error";
    // The class name only: a message can quote the input.
    const cls = e instanceof Error ? e.constructor.name : typeof e;
    logHook(repoRoot ?? findRepoRoot(process.cwd()), `${String(agent)} ${String(event)} ${code} ${cls}`);
    return { result: code };
  }
}
