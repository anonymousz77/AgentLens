import type { Check, Diff, Regression, Session } from "../types";
import type { BreakdownItem } from "../scoring/score";
import type { ParseStats } from "../capture/usageTypes";

/** Which rule of the capture design (§9) gave a session its cost. */
export type CostSource = "reported" | "priced" | "manual" | "unknown" | "estimated";

/** One `agent_usage` row: what one source reported for one agent session. */
export interface UsageSourceRow {
  source: string;
  agent_session_id: string;
  model: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  cost_usd: number | null;
  cost_source: string | null;
  started_at: string | null;
  ended_at: string | null;
  active_ms: number | null;
  parse_stats: ParseStats | null;
}

export interface ToolCallRow {
  source: string;
  tool_name: string;
  count: number;
  errors: number;
  total_ms: number | null;
}

/** Usage shown for a session: tokens of the preferred source, cost with its source, tool calls. */
export interface SessionUsage {
  cost_usd: number | null;
  cost_source: CostSource | null;
  /** The agent hook that recorded the session ("claude-code", "cursor"), else null. */
  capture_source: string | null;
  model: string | null;
  /** Source the token counts come from (transcript, else OTLP, else another reader). */
  token_source: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  sources: UsageSourceRow[];
  tool_calls: ToolCallRow[];
}

export interface SessionSummary {
  id: string;
  agent_name: string | null;
  started_at: string;
  ended_at: string | null;
  score: number | null;
  files_changed: number;
  lines_added: number;
  lines_removed: number;
  regressions_count: number;
  task: string | null;
  cost_estimated: number;
}

export interface CheckDelta {
  kind: string;
  baseline: Check | null;
  final: Check | null;
  passed_delta: number;
  failed_delta: number;
  coverage_delta: number | null;
}

export interface SessionDetail {
  session: Session;
  diff: Diff | null;
  baseline_checks: Check[];
  final_checks: Check[];
  /** One entry per check kind present in either phase. */
  deltas: CheckDelta[];
  /** Regressions as stored in the DB. */
  regressions: Regression[];
  /** Score breakdown recomputed live via computeScore. */
  score_breakdown: BreakdownItem[];
  /** Score recomputed live — always up to date with current config. */
  score: number;
  /** Tokens, cost and tool calls (capture design §9). */
  usage: SessionUsage;
}

export interface ScoreOverTimePoint {
  started_at: string;
  score: number | null;
}

export interface CoverageOverTimePoint {
  started_at: string;
  coverage_pct: number | null;
}

export interface AgentStats {
  sessions_count: number;
  avg_score: number | null;
  total_regressions_caught: number;
  avg_cost_usd: number | null;
  avg_tokens: number | null;
  /** Ordered oldest → newest. */
  score_over_time: ScoreOverTimePoint[];
  /** Ordered oldest → newest. */
  coverage_over_time: CoverageOverTimePoint[];
}
