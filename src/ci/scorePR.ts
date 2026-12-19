import { execFileSync } from "node:child_process";
import fs from "node:fs";
import pc from "picocolors";
import { runChecks } from "../pipeline";
import { computeScore } from "../scoring/score";
import { unrecognisedTestNote } from "../scoring/format";
import { detectRegressions } from "../scoring/regressions";
import { failedWithoutResults } from "../scoring/tests";
import { loadScoringConfig, type ConfigSource } from "../config";
import { isCiEnvironment } from "../checks/cache";
import { createWorktree, removeWorktree } from "./worktree";
import type { Check, CheckPhase } from "../types";
import type { PreCheckResult } from "../pipeline";
import type { BreakdownItem } from "../scoring/score";
import type { DetectedRegression } from "../scoring/regressions";

export type BaselineMode = "clean" | "delta";

export interface CIPRResult {
  score: number;
  breakdown: BreakdownItem[];
  regressions: DetectedRegression[];
  finalChecks: PreCheckResult[];
  baselineMode: BaselineMode;
  baselineNote?: string;
  /** Set when test output was not recognised (see unrecognisedTestNote). */
  testNote?: string;
  /** Base commit the pull request was compared against (delta mode). */
  baseSha?: string;
  /**
   * Commit whose committed `.skry/config.json` applied in CI: the base commit
   * for a pull request, HEAD for a build of pushed commits. Absent in CI: the
   * defaults applied.
   */
  configSha?: string;
  /** Where the config came from; pass it on to read the gate settings the same way. */
  configSource: NonNullable<ConfigSource["ci"]>;
}

// Converts PreCheckResult[] to Check[] with synthetic ids for use with the scoring engine.
export function toChecks(results: PreCheckResult[], phase: CheckPhase): Check[] {
  return results.map((r, i) => ({
    id: `ci-${phase}-${i}`,
    session_id: "ci",
    kind: r.kind,
    phase,
    passed: r.passed,
    failed: r.failed,
    total: r.total,
    coverage_pct: r.coverage_pct,
    runtime_ms: r.runtime_ms,
    raw_output: r.raw_output,
    unparsed: r.unparsed ? 1 : 0,
    exit_code: r.exit_code ?? null,
  }));
}

// Synthesizes a "clean" baseline from final checks: all tests passing, zero type/lint errors.
// A final test run that failed without producing results (unrecognised output, or a summary of
// zero tests from a command that exited non-zero) gets a clean baseline of at least one test, so
// it reads as a build break: never 0/0 against 0/0, a clean pass. One whose unrecognised output
// came from a passing command is missing data.
function synthesizeBaseline(finalChecks: PreCheckResult[]): Check[] {
  return toChecks(finalChecks, "final").map((r, i) => {
    if (r.kind === "test") {
      const total = failedWithoutResults(r) ? Math.max(1, r.total) : r.total;
      return {
        id: `ci-baseline-synth-${i}`,
        session_id: "ci",
        kind: r.kind,
        phase: "baseline" as const,
        passed: total,
        failed: 0,
        total,
        coverage_pct: null,
        runtime_ms: null,
        raw_output: null,
      };
    }
    // type / lint: clean state has zero errors
    return {
      id: `ci-baseline-synth-${i}`,
      session_id: "ci",
      kind: r.kind,
      phase: "baseline" as const,
      passed: 0,
      failed: 0,
      total: 0,
      coverage_pct: null,
      runtime_ms: null,
      raw_output: null,
    };
  });
}

function getRefDiff(repoRoot: string, baseRef: string): string {
  try {
    return execFileSync("git", ["diff", `${baseRef}...HEAD`], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
      maxBuffer: 10 * 1024 * 1024,
      windowsHide: true,
    });
  } catch {
    return "";
  }
}

function getLastCommitDiff(repoRoot: string): string {
  try {
    // Check if HEAD has a parent
    execFileSync("git", ["rev-parse", "HEAD~1"], {
      cwd: repoRoot,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    return execFileSync("git", ["diff", "HEAD~1", "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
      maxBuffer: 10 * 1024 * 1024,
      windowsHide: true,
    });
  } catch {
    return "";
  }
}

export interface ScorePROptions {
  baseRef?: string;
  /**
   * Use the working tree's `.skry/config.json` (`--working-tree-config`): for
   * a developer scoring their own uncommitted settings. Never in CI, where the
   * working tree is the change being judged.
   */
  workingTreeConfig?: boolean;
  // Injectable for testing: replaces the real runChecks call
  runChecksOverride?: (repoRoot: string) => PreCheckResult[] | Promise<PreCheckResult[]>;
}

export async function scorePR(repoRoot: string, opts: ScorePROptions = {}): Promise<CIPRResult> {
  // CI: the working tree is the untrusted PR, so its config (check policy,
  // credential allow-list, scoring, gate) is ignored; the base commit's
  // committed config is used instead. A build without a base (a push) uses
  // the config committed at HEAD, never uncommitted edits.
  let ciBaseSha: string | undefined;
  let configSha: string | undefined;
  // Only an explicit opt-in trusts the working tree: an unrecognised CI
  // system looks exactly like a developer's machine.
  const local = opts.workingTreeConfig === true;
  if (local && isCiEnvironment()) {
    throw new Error("--working-tree-config is refused in CI: there the working tree is the change being scored");
  }
  const configSource = (): NonNullable<ConfigSource["ci"]> => (local ? { workingTree: true } : { baseSha: configSha });
  const runner = (root: string) =>
    opts.runChecksOverride
      ? opts.runChecksOverride(root)
      : runChecks(root, { configRoot: repoRoot, ci: configSource() });
  const effectiveBase = opts.baseRef ?? defaultBaseRef();

  let baselineChecks: Check[];
  let finalChecks: PreCheckResult[];
  let patch: string;
  let baselineMode: BaselineMode;
  let baselineNote: string | undefined;

  if (effectiveBase) {
    // ── DELTA MODE ─────────────────────────────────────────────────────────
    let baseSha: string;
    try {
      baseSha = execFileSync("git", ["rev-parse", effectiveBase], {
        cwd: repoRoot,
        encoding: "utf8",
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      }).trim();
    } catch {
      console.warn(
        pc.yellow(
          `skry ci: cannot resolve base ref "${effectiveBase}", falling back to clean baseline`
        )
      );
      baseSha = "";
    }

    if (baseSha) {
      ciBaseSha = baseSha;
      configSha = baseSha;
      let wtPath: string | null = null;
      let baselinePreChecks: PreCheckResult[] = [];
      try {
        wtPath = createWorktree(repoRoot, baseSha);
        baselinePreChecks = await runner(wtPath);
      } catch (e) {
        console.warn(
          pc.yellow(`skry ci: worktree checks failed (${String(e)}), falling back to clean baseline`)
        );
      } finally {
        if (wtPath) {
          try {
            removeWorktree(repoRoot, wtPath);
          } catch {
            // non-fatal
          }
        }
      }

      if (baselinePreChecks.length > 0) {
        baselineChecks = toChecks(baselinePreChecks, "baseline");
        finalChecks = await runner(repoRoot);
        patch = getRefDiff(repoRoot, baseSha);
        baselineMode = "delta";
      } else {
        // Degrade to clean mode
        finalChecks = await runner(repoRoot);
        baselineChecks = synthesizeBaseline(finalChecks);
        patch = getLastCommitDiff(repoRoot);
        baselineMode = "clean";
        baselineNote = `delta mode degraded — base checks produced no results for ${effectiveBase}`;
      }
    } else {
      // baseSha resolution failed: in CI the PR's own config is not trusted,
      // and there is no base config to use instead.
      if (!local) {
        console.warn(
          pc.yellow(
            `skry ci: repository config ignored (base "${effectiveBase}" not found); scoring and gate use the defaults. Fetch the base branch (e.g. actions/checkout with fetch-depth: 0).`
          )
        );
      }
      finalChecks = await runner(repoRoot);
      baselineChecks = synthesizeBaseline(finalChecks);
      patch = getLastCommitDiff(repoRoot);
      baselineMode = "clean";
      baselineNote = `delta mode degraded — could not resolve ${effectiveBase}${local ? "" : "; default config applied"}`;
    }
  } else {
    // ── CLEAN MODE ─────────────────────────────────────────────────────────
    if (local) {
      // working-tree config (see configSource)
    } else if (trustsHeadConfig()) {
      configSha = headCommit(repoRoot);
    } else {
      console.warn(
        pc.yellow(
          "skry ci: no base ref, and this build is not of a protected branch: repository config ignored, scoring and gate use the defaults. Pass --base <ref> to score against the base commit's config."
        )
      );
    }
    finalChecks = await runner(repoRoot);
    baselineChecks = synthesizeBaseline(finalChecks);
    patch = getLastCommitDiff(repoRoot);
    baselineMode = "clean";
  }

  const finalCheckObjs = toChecks(finalChecks, "final");
  // The PR cannot tune its own scoring: weights come from the base commit.
  const scoringConfig = loadScoringConfig(repoRoot, { ci: configSource() });
  const scoreResult = computeScore({ baseline: baselineChecks, final: finalCheckObjs }, scoringConfig);
  const regressions = detectRegressions(baselineChecks, finalCheckObjs, patch);
  const testNote = unrecognisedTestNote(baselineChecks, finalCheckObjs);

  return {
    score: scoreResult.score,
    breakdown: scoreResult.breakdown,
    regressions,
    finalChecks,
    baselineMode,
    ...(baselineNote !== undefined ? { baselineNote } : {}),
    ...(testNote !== null ? { testNote } : {}),
    ...(ciBaseSha !== undefined ? { baseSha: ciBaseSha } : {}),
    ...(configSha !== undefined ? { configSha } : {}),
    configSource: configSource(),
  };
}

/**
 * Whether HEAD's committed config may be used when there is no base: on the
 * developer's own machine, and in CI only for builds of a protected branch
 * (a scheduled GitHub build runs the default branch). Never for a build that
 * may be running a pull request or an unprotected branch, whose author could
 * lower their own bar.
 */
export function trustsHeadConfig(env: NodeJS.ProcessEnv = process.env): boolean {
  if (!isCiEnvironment(env)) return true;
  const github = env["GITHUB_EVENT_NAME"];
  if (github !== undefined) {
    if (github === "schedule") return true;
    return ["push", "workflow_dispatch"].includes(github) && env["GITHUB_REF_PROTECTED"] === "true";
  }
  const gitlab = env["CI_PIPELINE_SOURCE"];
  if (gitlab !== undefined) {
    return ["push", "schedule", "web"].includes(gitlab) && env["CI_COMMIT_REF_PROTECTED"] === "true";
  }
  return false;
}

/**
 * The base CI provides when none is passed: a pull request's base branch, or
 * for a GitHub merge queue run the queue's base commit (merge_group events
 * set no GITHUB_BASE_REF).
 */
export function defaultBaseRef(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const base = env["GITHUB_BASE_REF"];
  if (base) return base;
  if (env["GITHUB_EVENT_NAME"] === "merge_group" && env["GITHUB_EVENT_PATH"]) {
    try {
      const event = JSON.parse(fs.readFileSync(env["GITHUB_EVENT_PATH"], "utf8")) as {
        merge_group?: { base_sha?: unknown };
      };
      const sha = event.merge_group?.base_sha;
      if (typeof sha === "string" && /^[0-9a-f]{40,64}$/i.test(sha)) return sha;
    } catch {
      // unreadable event file: no base
    }
  }
  return undefined;
}

function headCommit(repoRoot: string): string | undefined {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    }).trim();
  } catch {
    return undefined;
  }
}
