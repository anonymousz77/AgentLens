import pc from "picocolors";
import { computeDiff } from "./git/diff";
import { takeSnapshot, currentHead } from "./git/snapshot";
import {
  insertSession,
  setLivePid,
  updateSession,
  insertDiff,
  insertCheck,
  getChecksByPhase,
  getDiff,
  insertRegression,
  updateSessionScore,
  updateSessionCost,
  getSessionById,
} from "./db/sessions";
import { loadChecksConfig, loadScoringConfig, loadCostConfig } from "./config";
import { computeScore } from "./scoring/score";
import { detectRegressions } from "./scoring/regressions";
import { detectChecks } from "./checks/detect";
import { defaultConcurrency, runPool } from "./checks/pool";
import { reapLeaders, resolveTrustedExecutable, type Leader } from "./checks/exec";
import { checkEnv, runCommand } from "./checks/run";
import {
  cacheDisabled,
  cacheKey,
  openCheckCache,
  repoCacheDir,
  toolchainFingerprint,
  type CachedRun,
  type CheckCache,
} from "./checks/cache";
import { withToolCachePolicy, type ToolCacheMode } from "./checks/toolCaches";
import { LINKED_DEP_DIRS, createWorktree, pythonSitePackages, removeWorktree, worktreeEnv } from "./ci/worktree";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { selectParsers } from "./checks/parsers/index";
import type { ParseResult } from "./checks/parsers/types";
import { resolveCost, type CostSource } from "./run/wiring";
import { storeUsage, type AgentUsage } from "./capture/usage";
import type { Check, CheckKind, CheckPhase } from "./types";
import type { ScoreResult } from "./scoring/score";
import type { DetectedRegression } from "./scoring/regressions";
import { transaction, type Db } from "./db/driver";

export interface PreCheckResult {
  kind: CheckKind;
  passed: number;
  failed: number;
  total: number;
  coverage_pct: number | null;
  runtime_ms: number; // always populated from runCommand
  raw_output: string; // always populated from runCommand
  /** True when the result came from the check cache (ADR-0006) instead of a run. */
  cached?: boolean;
  /** The run hit its timeout (capture design §5.4): the result says nothing about the tree. */
  timed_out?: boolean;
  /** The check's program could not be started (missing tool, exit 127). */
  start_failed?: boolean;
  /** The test output matched no known format (ParseResult.unparsed). */
  unparsed?: boolean;
  /** Exit code of the check command (also for a cached result). */
  exit_code?: number;
}

export interface WatchPreBaseline {
  s0Sha: string;
  headSha: string;
  checkResults: PreCheckResult[];
}

export interface BaselineHandle {
  sessionId: string;
  s0Sha: string;
}

export interface SessionFinalResult {
  sessionId: string;
  score: number;
  tokens: number | null;
  cost_usd: number | null;
  cost_estimated: number;
  cost_source: CostSource;
  filesChanged: number;
  linesAdded: number;
  linesRemoved: number;
  scoreResult: ScoreResult;
  regressions: DetectedRegression[];
  baseline: Check[];
  final: Check[];
  /**
   * The state this session ended in, usable as the next session's baseline
   * (`skry watch` chains sessions this way instead of re-checking).
   */
  next: WatchPreBaseline;
}

export interface RunChecksOptions {
  signal?: AbortSignal;
  /** Repository whose .skry/config.json applies (defaults to the check cwd;
   *  differs when checks run in a temporary worktree). */
  configRoot?: string;
  /** CI mode: do not trust the working tree's check policy (see loadChecksConfig). */
  ci?: { baseSha?: string };
  /** Import roots put first on PYTHONPATH (default: the worktree's, see worktreeEnv). */
  pythonPath?: readonly string[];
  /**
   * Commit or snapshot whose tree is being checked. Enables the result cache
   * (ADR-0006); results are stored only if the tree is unchanged after the run.
   */
  cacheAt?: string;
  /** Reuse cached results (default true); false still records fresh ones. */
  cacheRead?: boolean;
  /**
   * Last word on recording fresh results, asked after the run. `skry watch`
   * answers false when files changed during the run, even if they were
   * changed back: the results may describe an intermediate state.
   */
  mayStore?: () => boolean | Promise<boolean>;
}

/** Thrown when a check run is cancelled; sessions are not scored then. */
export class ChecksAbortedError extends Error {
  constructor() {
    super("check run was cancelled");
    this.name = "AbortError";
  }
}

/**
 * Detects and runs the project's checks concurrently (ADR-0005). Results keep
 * the order test → type → lint. A check that cannot start or times out is
 * recorded as a failure by its parser; a cancelled run throws.
 */
export async function runChecks(repoRoot: string, opts: RunChecksOptions = {}): Promise<PreCheckResult[]> {
  const detected = detectChecks(repoRoot);
  const parsers = selectParsers(detected.ecosystem);
  const cfg = loadChecksConfig(opts.configRoot ?? repoRoot, { ci: opts.ci });
  const pythonPath = opts.pythonPath ?? worktreeEnv(repoRoot).pythonPath;

  const plan: Array<{
    kind: "test" | "type" | "lint";
    spec: NonNullable<ReturnType<typeof detectChecks>["test"]>;
    parse: (output: string, exitCode: number) => ParseResult;
  }> = [];
  if (detected.test) plan.push({ kind: "test", spec: detected.test, parse: parsers.test });
  if (detected.type) plan.push({ kind: "type", spec: detected.type, parse: parsers.type });
  if (detected.lint) plan.push({ kind: "lint", spec: detected.lint, parse: parsers.lint });

  // Tool caches never come from the checkout (ADR-0014); in CI or with
  // --no-cache nothing from an earlier run is read at all.
  const isolated = opts.ci !== undefined || cacheDisabled();
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "skry-run-"));
  const cacheRoot = opts.configRoot ?? repoRoot;
  // A temporary worktree (bisect, snapshot re-checks) gets a fresh tool cache:
  // its random path would otherwise leave a new tsbuildinfo behind per run.
  const inWorktree = path.resolve(repoRoot) !== path.resolve(cacheRoot);
  const toolMode: ToolCacheMode =
    isolated || inWorktree
      ? { kind: "isolated", scratch }
      : { kind: "local", dir: path.join(repoCacheDir(cacheRoot), "tools"), scratch };

  // A broken cache must never break a check run: every cache step falls back
  // to running (and returning) the checks without it.
  let cacheWarned = false;
  const cacheFailed = (e: unknown): void => {
    if (!cacheWarned) console.warn(pc.yellow(`  ⚠ check cache unavailable, running without it: ${String(e)}`));
    cacheWarned = true;
  };
  let cache: CheckCache | null = null;
  let tree: string | null = null;
  // In a monorepo the same tree is checked differently from each package.
  let where: { prefix: string; top: string } | null = null;
  if (!isolated && opts.cacheAt) {
    try {
      cache = openCheckCache(cacheRoot);
      tree = cache ? treeOf(repoRoot, opts.cacheAt) : null;
      where = cache ? gitLocation(repoRoot) : null;
    } catch (e) {
      cacheFailed(e);
      cache?.close();
      cache = null;
    }
  }
  // Keyed without worktree import roots: they follow from the tree and the
  // installed packages, and their random worktree path would defeat reuse.
  const { env } = checkEnv(cfg);
  // One fingerprint for the run (every task's executables), taken again after
  // it: a check that installs or relinks dependencies must not store its
  // result under the key of the dependencies it started with. Null: the
  // run's inputs cannot be described, so nothing is looked up or stored.
  const fingerprint = (): string | null => {
    if (tree === null || where === null) return null;
    try {
      return toolchainFingerprint(repoRoot, {
        executables: [...new Set([...plan.map((t) => t.spec.cmd), "node"])].map((c) =>
          resolveTrustedExecutable(c, { cwd: repoRoot, env })
        ),
        sitePackages: detected.ecosystem === "python" ? pythonSitePackages(cacheRoot) : [],
        repoRoots: [cacheRoot],
        upTo: where.top,
      });
    } catch (e) {
      cacheFailed(e);
      return null;
    }
  };
  const toolchain = fingerprint();
  const keyOf = (task: (typeof plan)[number]): string | null => {
    if (tree === null || where === null || toolchain === null) return null;
    return cacheKey({
      tree,
      dir: where.prefix,
      context: inWorktree ? "worktree" : "checkout",
      kind: task.kind,
      argv: [task.spec.cmd, ...task.spec.args],
      toolchain,
      env,
    });
  };
  const lookup = (key: string | null): CachedRun | null => {
    if (key === null || opts.cacheRead === false || cache === null) return null;
    try {
      return cache.get(key);
    } catch (e) {
      cacheFailed(e);
      return null;
    }
  };

  // Files touched during the run make its results unreliable even if they
  // end up as they were (an agent breaks a file mid-run, then reverts it).
  const runStartedMs = Date.now();
  const fresh: Array<{ key: string; kind: string; run: CachedRun }> = [];
  const leaders: Leader[] = [];
  let reaped: Promise<unknown> = Promise.resolve();
  let aborted = false;
  try {
    const results = await runPool(
      plan.map((task) => async (signal: AbortSignal | undefined): Promise<PreCheckResult | null> => {
        try {
          const key = keyOf(task);
          const hit = lookup(key);
          let run: CachedRun;
          let timedOut = false;
          let startFailed = false;
          if (hit !== null) {
            run = hit;
          } else {
            const spec = withToolCachePolicy(task.spec, toolMode, repoRoot);
            const res = await runCommand(spec, repoRoot, cfg, signal, (l) => leaders.push(l), { pythonPath });
            if (res.aborted) {
              aborted = true;
              return null;
            }
            run = { exitCode: res.exitCode, output: res.output, runtime_ms: res.runtime_ms };
            timedOut = res.timedOut;
            startFailed = !res.timedOut && res.exitCode === 127;
            // A timeout, a missing tool or a process killed from outside (exit
            // codes above 127: a signal, the OOM killer, a Windows crash code)
            // says more about the machine than the tree.
            const abnormal = res.timedOut || res.exitCode === 127 || res.exitCode > 127 || res.exitCode < 0;
            if (key !== null && !abnormal) fresh.push({ key, kind: task.kind, run });
          }
          const r = task.parse(run.output, run.exitCode);
          return {
            kind: task.kind,
            passed: r.passed,
            failed: r.failed,
            total: r.total,
            coverage_pct: r.coverage_pct ?? null,
            runtime_ms: run.runtime_ms,
            raw_output: run.output,
            ...(hit !== null ? { cached: true } : {}),
            ...(timedOut ? { timed_out: true } : {}),
            ...(startFailed ? { start_failed: true } : {}),
            ...(r.unparsed ? { unparsed: true } : {}),
            exit_code: run.exitCode,
          };
        } catch (e) {
          console.warn(pc.yellow(`  ⚠ ${task.kind} check failed: ${String(e)}`));
          return null;
        }
      }),
      { concurrency: cfg.concurrency ?? defaultConcurrency(os.availableParallelism()), signal: opts.signal }
    );

    // One process snapshot for the whole batch (Windows), in the background.
    reaped = reapLeaders(leaders).catch(() => {});
    if (aborted || opts.signal?.aborted) throw new ChecksAbortedError();

    // Record fresh results only if the tree is still the one they describe:
    // files edited during the run (an agent still working, a check that
    // rewrites files) make them unreliable for this key. Dependency
    // directories linked into a worktree are not part of the checked tree.
    if (cache && tree !== null && fresh.length > 0) {
      try {
        // Same recipe as the snapshot being checked: a commit checked out in a
        // worktree never contains the dependency links createWorktree adds.
        const after = treeOf(repoRoot, takeSnapshot(repoRoot, { exclude: inWorktree ? linkedDepDirs(repoRoot) : [] }));
        if (
          after === tree &&
          !touchedSince(repoRoot, runStartedMs) &&
          fingerprint() === toolchain &&
          (await (opts.mayStore?.() ?? true))
        ) {
          for (const f of fresh) cache.put(f.key, f.kind, f.run);
        }
      } catch (e) {
        cacheFailed(e);
      }
    }
    return results.filter((r): r is PreCheckResult => r !== null && r !== undefined);
  } finally {
    cache?.close();
    removeScratch(scratch, reaped);
  }
}

/**
 * Deletes a run's scratch directory without ever failing the run: a check
 * that timed out may still hold files there (Windows) until it is reaped, so
 * a failed attempt is retried once the processes are gone.
 */
function removeScratch(dir: string, reaped: Promise<unknown>): void {
  const remove = (): boolean => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return true;
    } catch {
      return false;
    }
  };
  if (!remove()) {
    void reaped.then(() => {
      // Still busy: it stays in the OS temp directory.
      remove();
    });
  }
}

/** Dependency directories that are links (as createWorktree makes them), not real directories. */
function linkedDepDirs(root: string): string[] {
  return LINKED_DEP_DIRS.filter((d) => {
    try {
      return fs.lstatSync(path.join(root, d)).isSymbolicLink();
    } catch {
      return false;
    }
  });
}

/**
 * Whether any file of the checked tree (tracked or untracked, not ignored)
 * was modified at or after `sinceMs`. Links are judged by the link itself.
 */
export function touchedSince(repoRoot: string, sinceMs: number): boolean {
  // ":/" lists the whole repository, also from a package's directory.
  const listed = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ":/"], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 256 * 1024 * 1024,
    windowsHide: true,
  });
  for (const rel of new Set(listed.split("\0"))) {
    if (rel === "") continue;
    try {
      if (fs.lstatSync(path.join(repoRoot, rel)).mtimeMs >= sinceMs) return true;
    } catch {
      // deleted during the run: the tree comparison sees that
    }
  }
  return false;
}

/**
 * Where `dir` sits in its repository: its path relative to the top level
 * ("" at the top, else ending in "/") and the top level itself.
 */
function gitLocation(dir: string): { prefix: string; top: string } {
  const [top = "", prefix = ""] = execFileSync("git", ["rev-parse", "--show-toplevel", "--show-prefix"], {
    cwd: dir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  }).split(/\r?\n/);
  return { prefix: prefix.trim(), top: path.resolve(top.trim()) };
}

/** Tree object of a commit or snapshot. */
function treeOf(repoRoot: string, sha: string): string {
  return execFileSync("git", ["rev-parse", `${sha}^{tree}`], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  }).trim();
}

export function storeChecks(
  db: Db,
  sessionId: string,
  results: PreCheckResult[],
  phase: CheckPhase
): void {
  for (const r of results) {
    insertCheck(db, {
      session_id: sessionId,
      kind: r.kind,
      phase,
      passed: r.passed,
      failed: r.failed,
      total: r.total,
      coverage_pct: r.coverage_pct,
      runtime_ms: r.runtime_ms,
      raw_output: r.raw_output,
      cached: r.cached === true,
      timed_out: r.timed_out === true,
      start_failed: r.start_failed === true,
      unparsed: r.unparsed === true,
      exit_code: r.exit_code ?? null,
    });
  }
}

export async function captureWatchPreBaseline(
  repoRoot: string,
  opts: RunChecksOptions & { exclude?: readonly string[] } = {}
): Promise<WatchPreBaseline> {
  const { exclude, ...checkOpts } = opts;
  const s0Sha = takeSnapshot(repoRoot, { exclude });
  const headSha = currentHead(repoRoot);
  const checkResults = await runChecks(repoRoot, { cacheAt: s0Sha, ...checkOpts });
  return { s0Sha, headSha, checkResults };
}

export function openSessionFromPreBaseline(
  db: Db,
  repoRoot: string,
  pre: WatchPreBaseline,
  agentName: string | null = null,
  livePid?: number
): BaselineHandle {
  const sessionId = insertSession(db, {
    repo_path: repoRoot,
    agent_name: agentName,
    git_base_sha: pre.headSha,
    notes: null,
    task: null,
  });
  if (livePid !== undefined) setLivePid(db, sessionId, livePid);
  storeChecks(db, sessionId, pre.checkResults, "baseline");
  return { sessionId, s0Sha: pre.s0Sha };
}

export async function captureBaseline(
  repoRoot: string,
  db: Db,
  opts?: {
    agentName?: string | null;
    notes?: string | null;
    task?: string | null;
    signal?: AbortSignal;
    /** PID of the process that keeps this session open (`skry run`). */
    livePid?: number;
    /** Repository-relative paths left out of the snapshot (files an agent writes for itself). */
    exclude?: readonly string[];
  }
): Promise<BaselineHandle> {
  const pre = await captureWatchPreBaseline(repoRoot, { signal: opts?.signal, exclude: opts?.exclude });
  const sessionId = insertSession(db, {
    repo_path: repoRoot,
    agent_name: opts?.agentName ?? null,
    git_base_sha: pre.headSha,
    notes: opts?.notes ?? null,
    task: opts?.task ?? null,
  });
  if (opts?.livePid !== undefined) setLivePid(db, sessionId, opts.livePid);
  storeChecks(db, sessionId, pre.checkResults, "baseline");
  return { sessionId, s0Sha: pre.s0Sha };
}

/** The end state of a session, captured the moment it ended. */
export interface SessionEndSnapshot {
  s1Sha: string;
  headSha: string;
  endedAt: string;
}

export function snapshotSessionEnd(repoRoot: string, exclude?: readonly string[]): SessionEndSnapshot {
  return { s1Sha: takeSnapshot(repoRoot, { exclude }), headSha: currentHead(repoRoot), endedAt: new Date().toISOString() };
}

export interface FinalizeOptions extends RunChecksOptions {
  /** End state captured earlier (default: snapshot the tree now). */
  snapshot?: SessionEndSnapshot;
  /** Produces the final check results (default: run checks on the live tree). */
  finalChecks?: (s1Sha: string) => Promise<PreCheckResult[]>;
  /**
   * Reads the agent's own usage for the session (`skry run --agent`), given
   * its time span. `agentIdentified` makes a session with no usable record
   * cost unknown instead of estimated (capture design §9).
   */
  usage?: (span: { startedAt: string | null; endedAt: string }) => Promise<{ rows: AgentUsage[]; agentIdentified: boolean }>;
  /** Repository-relative paths left out of the end snapshot, as they were of the baseline. */
  exclude?: readonly string[];
}

/**
 * Runs the checks against a commit (or snapshot) in a detached worktree, so
 * the user's checkout is never touched. Configuration comes from `repoRoot`.
 */
export async function runChecksAt(repoRoot: string, sha: string, opts: RunChecksOptions = {}): Promise<PreCheckResult[]> {
  let wtPath: string | null = null;
  try {
    wtPath = createWorktree(repoRoot, sha);
    return await runChecks(wtPath, { configRoot: repoRoot, cacheAt: sha, ...opts });
  } finally {
    if (wtPath) removeWorktree(repoRoot, wtPath);
  }
}

export async function finalizeSession(
  repoRoot: string,
  db: Db,
  handle: BaselineHandle,
  costOverride?: { tokensIn: number; tokensOut: number },
  opts: FinalizeOptions = {}
): Promise<SessionFinalResult> {
  const { s1Sha, headSha, endedAt } = opts.snapshot ?? snapshotSessionEnd(repoRoot, opts.exclude);
  const { filesChanged, linesAdded, linesRemoved, patch } = computeDiff(
    repoRoot,
    handle.s0Sha,
    s1Sha
  );

  const finalCheckResults = opts.finalChecks
    ? await opts.finalChecks(s1Sha)
    : await runChecks(repoRoot, { cacheAt: s1Sha, ...opts });
  storeChecks(db, handle.sessionId, finalCheckResults, "final");

  transaction(db, () => {
    updateSession(db, {
      id: handle.sessionId,
      ended_at: endedAt,
      git_head_sha: headSha,
    });
    insertDiff(db, {
      session_id: handle.sessionId,
      files_changed: filesChanged,
      lines_added: linesAdded,
      lines_removed: linesRemoved,
      patch,
    });
  });

  const baseline = getChecksByPhase(db, handle.sessionId, "baseline");
  const final = getChecksByPhase(db, handle.sessionId, "final");
  const diff = getDiff(db, handle.sessionId);

  const scoringConfig = loadScoringConfig(repoRoot);
  const scoreResult = computeScore({ baseline, final }, scoringConfig);
  const regressions = detectRegressions(baseline, final, diff?.patch ?? "");

  transaction(db, () => {
    updateSessionScore(db, handle.sessionId, scoreResult.score);
    for (const reg of regressions) {
      insertRegression(db, {
        session_id: handle.sessionId,
        description: reg.description,
        file: reg.file,
        hunk: reg.hunk,
        severity: reg.severity,
      });
    }
  });

  const costConfig = loadCostConfig(repoRoot);
  const usage = opts.usage ? await opts.usage({ startedAt: getSessionById(db, handle.sessionId)?.started_at ?? null, endedAt }) : null;
  const { tokens, cost_usd, cost_estimated, cost_source } = transaction(db, () => {
    if (usage) storeUsage(db, handle.sessionId, usage.rows);
    const resolved = resolveCost(
      {
        tokensIn: costOverride?.tokensIn,
        tokensOut: costOverride?.tokensOut,
        linesAdded,
        linesRemoved,
        usage: usage?.rows,
        agentIdentified: usage?.agentIdentified,
      },
      costConfig
    );
    updateSessionCost(db, handle.sessionId, resolved.tokens, resolved.cost_usd, resolved.cost_estimated, resolved.cost_source);
    return resolved;
  });

  return {
    sessionId: handle.sessionId,
    score: scoreResult.score,
    tokens,
    cost_usd,
    cost_estimated,
    cost_source,
    filesChanged,
    linesAdded,
    linesRemoved,
    scoreResult,
    regressions,
    baseline,
    final,
    next: { s0Sha: s1Sha, headSha, checkResults: finalCheckResults },
  };
}

/** Why a hook session's score is what it is (capture design §5.4). */
export type ScoreStatus = "scored" | "partial" | "no-baseline" | "checks-unrunnable";

/**
 * Which check kinds a hook session is scored on. A kind whose baseline timed
 * out or could not start says nothing about the tree, so it is left out
 * (`partial`); with none left there is no baseline (`no-baseline`). A test
 * run that found no tests on either side usually needs a gitignored file the
 * worktree lacks (`.env`, generated code): the session is not scored
 * (`checks-unrunnable`), so it never looks clean by default. (Lint and types
 * legitimately report zero problems, so only tests count here.)
 */
export function comparableKinds(baseline: Check[], final: Check[]): { kinds: Set<CheckKind>; status: ScoreStatus } {
  // Unrecognised test output says nothing about the tree either.
  const ran = (c: Check): boolean => c.timed_out !== 1 && c.start_failed !== 1 && !(c.kind === "test" && c.unparsed === 1);
  const kinds = new Set<CheckKind>();
  let excluded = false;
  for (const b of baseline) {
    if (ran(b)) kinds.add(b.kind);
    else excluded = true;
  }
  const test = { b: baseline.find((c) => c.kind === "test"), f: final.find((c) => c.kind === "test") };
  if (test.b && test.f && kinds.has("test") && test.b.total === 0 && test.f.total === 0) {
    return { kinds: new Set(), status: "checks-unrunnable" };
  }
  if (kinds.size === 0) return { kinds, status: "no-baseline" };
  return { kinds, status: excluded ? "partial" : "scored" };
}

export interface HookFinalizeParams {
  sessionId: string;
  s0Sha: string;
  s1Sha: string;
  /** Checks of `s1`, run by the caller in a worktree. */
  finalChecks: PreCheckResult[];
  /** Usage the readers found for the session (capture design §6–§8). */
  usage?: AgentUsage[];
}

/**
 * Stores the final checks, diff, score, regressions, usage and cost of a
 * hook session whose baseline is already stored. Unlike `finalizeSession`, it
 * never reads the live tree: both snapshots were written by the hooks.
 */
export function finalizeHookSession(repoRoot: string, db: Db, p: HookFinalizeParams): { score: number | null; status: ScoreStatus } {
  const { filesChanged, linesAdded, linesRemoved, patch } = computeDiff(repoRoot, p.s0Sha, p.s1Sha);
  const scoringConfig = loadScoringConfig(repoRoot);
  const costConfig = loadCostConfig(repoRoot);
  return transaction(db, () => {
    db.prepare("DELETE FROM checks WHERE session_id = ? AND phase = 'final'").run(p.sessionId);
    db.prepare("DELETE FROM diffs WHERE session_id = ?").run(p.sessionId);
    db.prepare("DELETE FROM regressions WHERE session_id = ?").run(p.sessionId);
    storeChecks(db, p.sessionId, p.finalChecks, "final");
    insertDiff(db, { session_id: p.sessionId, files_changed: filesChanged, lines_added: linesAdded, lines_removed: linesRemoved, patch });

    const baselineAll = getChecksByPhase(db, p.sessionId, "baseline");
    const finalAll = getChecksByPhase(db, p.sessionId, "final");
    const { kinds, status } = comparableKinds(baselineAll, finalAll);
    let score: number | null = null;
    if (kinds.size > 0) {
      const baseline = baselineAll.filter((c) => kinds.has(c.kind));
      const final = finalAll.filter((c) => kinds.has(c.kind));
      const result = computeScore({ baseline, final }, scoringConfig);
      score = result.score;
      updateSessionScore(db, p.sessionId, result.score);
      for (const reg of detectRegressions(baseline, final, patch)) {
        insertRegression(db, { session_id: p.sessionId, description: reg.description, file: reg.file, hunk: reg.hunk, severity: reg.severity });
      }
    } else {
      db.prepare("UPDATE sessions SET score = NULL WHERE id = ?").run(p.sessionId);
    }
    const usage = p.usage ?? [];
    storeUsage(db, p.sessionId, usage);
    // A hook session always comes from an agent: with no usable record its
    // cost is unknown, never estimated from the diff (§9).
    const cost = resolveCost({ linesAdded, linesRemoved, usage, agentIdentified: true }, costConfig);
    updateSessionCost(db, p.sessionId, cost.tokens, cost.cost_usd, cost.cost_estimated, cost.cost_source);
    db.prepare("UPDATE sessions SET score_status = ?, capture_state = 'done' WHERE id = ?").run(status, p.sessionId);
    return { score, status };
  });
}
