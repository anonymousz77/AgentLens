import pc from "picocolors";
import { computeDiff } from "./git/diff";
import { takeSnapshot, currentHead } from "./git/snapshot";
import {
  insertSession,
  updateSession,
  insertDiff,
  insertCheck,
  getChecksByPhase,
  getDiff,
  insertRegression,
  updateSessionScore,
  updateSessionCost,
} from "./db/sessions";
import { loadChecksConfig, loadScoringConfig, loadCostConfig } from "./config";
import { computeScore } from "./scoring/score";
import { detectRegressions } from "./scoring/regressions";
import { detectChecks } from "./checks/detect";
import { runCommand } from "./checks/run";
import { defaultConcurrency, runPool } from "./checks/pool";
import { reapLeaders, type Leader } from "./checks/exec";
import { createWorktree, removeWorktree, worktreeEnv } from "./ci/worktree";
import os from "node:os";
import { selectParsers } from "./checks/parsers/index";
import { resolveCost } from "./run/wiring";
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
  tokens: number;
  cost_usd: number;
  cost_estimated: number;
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
    parse: (output: string, exitCode: number) => { passed: number; failed: number; total: number; coverage_pct?: number | null };
  }> = [];
  if (detected.test) plan.push({ kind: "test", spec: detected.test, parse: parsers.test });
  if (detected.type) plan.push({ kind: "type", spec: detected.type, parse: parsers.type });
  if (detected.lint) plan.push({ kind: "lint", spec: detected.lint, parse: parsers.lint });

  const leaders: Leader[] = [];
  let aborted = false;
  const results = await runPool(
    plan.map((task) => async (signal: AbortSignal | undefined): Promise<PreCheckResult | null> => {
      try {
        const res = await runCommand(task.spec, repoRoot, cfg, signal, (l) => leaders.push(l), { pythonPath });
        if (res.aborted) {
          aborted = true;
          return null;
        }
        const r = task.parse(res.output, res.exitCode);
        return {
          kind: task.kind,
          passed: r.passed,
          failed: r.failed,
          total: r.total,
          coverage_pct: r.coverage_pct ?? null,
          runtime_ms: res.runtime_ms,
          raw_output: res.output,
        };
      } catch (e) {
        console.warn(pc.yellow(`  ⚠ ${task.kind} check failed: ${String(e)}`));
        return null;
      }
    }),
    { concurrency: cfg.concurrency ?? defaultConcurrency(os.availableParallelism()), signal: opts.signal }
  );

  // One process snapshot for the whole batch (Windows), in the background.
  void reapLeaders(leaders).catch(() => {});
  if (aborted || opts.signal?.aborted) throw new ChecksAbortedError();
  return results.filter((r): r is PreCheckResult => r !== null && r !== undefined);
}

function storeChecks(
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
    });
  }
}

export async function captureWatchPreBaseline(
  repoRoot: string,
  opts: RunChecksOptions = {}
): Promise<WatchPreBaseline> {
  const s0Sha = takeSnapshot(repoRoot);
  const headSha = currentHead(repoRoot);
  const checkResults = await runChecks(repoRoot, opts);
  return { s0Sha, headSha, checkResults };
}

export function openSessionFromPreBaseline(
  db: Db,
  repoRoot: string,
  pre: WatchPreBaseline,
  agentName: string | null = null
): BaselineHandle {
  const sessionId = insertSession(db, {
    repo_path: repoRoot,
    agent_name: agentName,
    git_base_sha: pre.headSha,
    notes: null,
    task: null,
  });
  storeChecks(db, sessionId, pre.checkResults, "baseline");
  return { sessionId, s0Sha: pre.s0Sha };
}

export async function captureBaseline(
  repoRoot: string,
  db: Db,
  opts?: { agentName?: string | null; notes?: string | null; task?: string | null; signal?: AbortSignal }
): Promise<BaselineHandle> {
  const pre = await captureWatchPreBaseline(repoRoot, { signal: opts?.signal });
  const sessionId = insertSession(db, {
    repo_path: repoRoot,
    agent_name: opts?.agentName ?? null,
    git_base_sha: pre.headSha,
    notes: opts?.notes ?? null,
    task: opts?.task ?? null,
  });
  storeChecks(db, sessionId, pre.checkResults, "baseline");
  return { sessionId, s0Sha: pre.s0Sha };
}

/** The end state of a session, captured the moment it ended. */
export interface SessionEndSnapshot {
  s1Sha: string;
  headSha: string;
  endedAt: string;
}

export function snapshotSessionEnd(repoRoot: string): SessionEndSnapshot {
  return { s1Sha: takeSnapshot(repoRoot), headSha: currentHead(repoRoot), endedAt: new Date().toISOString() };
}

export interface FinalizeOptions extends RunChecksOptions {
  /** End state captured earlier (default: snapshot the tree now). */
  snapshot?: SessionEndSnapshot;
  /** Produces the final check results (default: run checks on the live tree). */
  finalChecks?: (s1Sha: string) => Promise<PreCheckResult[]>;
}

/**
 * Runs the checks against a commit (or snapshot) in a detached worktree, so
 * the user's checkout is never touched. Configuration comes from `repoRoot`.
 */
export async function runChecksAt(repoRoot: string, sha: string, opts: RunChecksOptions = {}): Promise<PreCheckResult[]> {
  let wtPath: string | null = null;
  try {
    wtPath = createWorktree(repoRoot, sha);
    return await runChecks(wtPath, { configRoot: repoRoot, ...opts });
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
  const { s1Sha, headSha, endedAt } = opts.snapshot ?? snapshotSessionEnd(repoRoot);
  const { filesChanged, linesAdded, linesRemoved, patch } = computeDiff(
    repoRoot,
    handle.s0Sha,
    s1Sha
  );

  const finalCheckResults = opts.finalChecks ? await opts.finalChecks(s1Sha) : await runChecks(repoRoot, opts);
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
  const { tokens, cost_usd, cost_estimated } = resolveCost(
    {
      tokensIn: costOverride?.tokensIn,
      tokensOut: costOverride?.tokensOut,
      linesAdded,
      linesRemoved,
    },
    costConfig
  );
  updateSessionCost(db, handle.sessionId, tokens, cost_usd, cost_estimated);

  return {
    sessionId: handle.sessionId,
    score: scoreResult.score,
    tokens,
    cost_usd,
    cost_estimated,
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
