/**
 * Core domain types for Skry.
 * These mirror the SQLite schema (see src/db/schema.ts) one-to-one.
 */

export type CheckKind = "test" | "type" | "lint" | "coverage";
export type CheckPhase = "baseline" | "final";
export type RegressionSeverity = "low" | "medium" | "high" | "critical";

export interface Session {
  id: string;
  repo_path: string;
  agent_name: string | null;
  started_at: string; // ISO 8601
  ended_at: string | null;
  git_base_sha: string | null;
  git_head_sha: string | null;
  score:          number | null; // 0-100
  tokens:         number | null;
  cost_usd:       number | null;
  cost_estimated: number;        // 0 = real tokens, 1 = diff-based estimate
  notes:          string | null;
  task:           string | null;
  /** v5: which cost rule applied (capture design §9); null on sessions scored before v5. */
  cost_source?: "reported" | "priced" | "manual" | "unknown" | "estimated" | null;
  /** v5: the agent hook that recorded the session ('claude-code', 'cursor'), else null. */
  capture_source?: string | null;
  /** v5: why the score is what it is (scored, partial, no-baseline, checks-unrunnable, capture-failed). */
  score_status?: string | null;
}

export interface Diff {
  id: string;
  session_id: string;
  files_changed: number;
  lines_added: number;
  lines_removed: number;
  patch: string;
}

export interface Check {
  id: string;
  session_id: string;
  kind: CheckKind;
  phase: CheckPhase;
  passed: number;
  failed: number;
  total: number;
  coverage_pct: number | null;
  runtime_ms: number | null;
  raw_output: string | null;
  /** 1 when the result came from the check cache (ADR-0006); absent on synthetic checks. */
  cached?: number;
  /** 1 when the run timed out (capture design §5.4). */
  timed_out?: number;
  /** 1 when the check's program could not be started. */
  start_failed?: number;
  /**
   * 1 when the test output matched no format Skry recognises: the counts say
   * nothing about the tests (see ParseResult.unparsed), and scoring treats the
   * result as missing data.
   */
  unparsed?: number;
  /**
   * Exit code of the check command; null or absent when unknown (rows stored
   * before schema v6, synthetic checks). A test run that exited non-zero
   * without running a test produced no results (see failedWithoutResults).
   */
  exit_code?: number | null;
}

export interface Regression {
  id: string;
  session_id: string;
  description: string;
  file: string | null;
  hunk: string | null;
  severity: RegressionSeverity;
}

export interface JudgeScore {
  id: string;
  session_id: string;
  dimension: string;
  score: number;
  confidence: number;
  rationale: string | null;
}

/**
 * Scoring weights. Persisted in .skry/config.json so users can tune them.
 * Used by the scoring engine (Phase 3).
 */
export interface ScoringConfig {
  base_score: number;
  test_regression_penalty: number; // per test that went green -> red
  new_failure_penalty: number; // per brand-new failing test
  build_break_penalty: number;
  coverage_delta_weight: number; // points per +/- 1% coverage
  type_error_delta_weight: number; // points per type error added/removed
  lint_error_delta_weight: number; // points per lint error added/removed
}

/**
 * Cost estimation parameters. Used to produce a transparent diff-based estimate.
 * Real per-agent token tracking is a Phase 7 adapter concern.
 */
export interface CostConfig {
  tokens_per_line: number; // estimated tokens per changed line
  base_overhead: number; // minimum tokens charged per session (context/prompt overhead)
  usd_per_million_tokens: number; // blended rate (input+output mix)
}

/**
 * LLM judge configuration. Off by default (provider: "none").
 * The judge scores qualitative dimensions and is stored separately from the
 * deterministic 0-100 score — never blended until calibration validates reliability.
 */
export interface JudgeConfig {
  provider: "none" | "anthropic" | "local" | "mock";
  model: string;
  baseURL: string | null;
}

export interface CiConfig {
  min_score: number;
}

/** Check execution policy (ADR-0005). */
export interface ChecksConfig {
  /** Per-check timeout in milliseconds. */
  timeout_ms: number;
  /** Checks run in parallel; null = min(3, cpus - 1). */
  concurrency: number | null;
  /** Extra environment variables checks may see (credentials are withheld by default). */
  env_allow: string[];
}

export interface SkryConfig {
  version: number;
  scoring: ScoringConfig;
  cost: CostConfig;
  judge: JudgeConfig;
  ci: CiConfig;
  checks: ChecksConfig;
}

export const DEFAULT_CONFIG: SkryConfig = {
  version: 1,
  scoring: {
    base_score: 100,
    test_regression_penalty: 15,
    new_failure_penalty: 8,
    build_break_penalty: 40,
    coverage_delta_weight: 0.5,
    type_error_delta_weight: 3,
    lint_error_delta_weight: 1,
  },
  cost: {
    tokens_per_line: 8,
    base_overhead: 200,
    usd_per_million_tokens: 3,
  },
  judge: {
    provider: "none",
    model: "claude-haiku-4-5-20251001",
    baseURL: null,
  },
  ci: {
    min_score: 70,
  },
  checks: {
    timeout_ms: 300_000,
    concurrency: null,
    env_allow: [],
  },
};
