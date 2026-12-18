/**
 * The normalised usage record every reader produces (DESIGN §5.3,
 * docs/designs/capture.md §3): types and pure helpers only, with no Node
 * imports, so the dashboard and the demo data can use them in a browser
 * build. Storage lives in `./usage`.
 */
export type UsageSource =
  | "claude-code-transcript"
  | "claude-code-otel"
  | "codex"
  | "gemini"
  | "cursor-hooks"
  | "aider";

export interface ToolCallStat {
  name: string;
  count: number;
  errors: number;
  /** Sum of the durations that could be measured; null when none could. */
  totalMs: number | null;
}

/** How much of a source could be read; shown by `skry doctor`. */
export interface ParseStats {
  files: number;
  linesRead: number;
  /** Lines that were not JSON, or JSON of the wrong shape for their type. */
  malformed: number;
  /** Lines over the line cap, skipped unread. */
  oversize: number;
  /** Lines outside the session's time window. */
  outOfWindow: number;
  /** Lines of types the reader does not use, by type. */
  skippedByType: Record<string, number>;
  /** More than half the lines were malformed: the numbers are withheld. */
  failed: boolean;
}

export interface AgentUsage {
  source: UsageSource;
  agentSessionId: string | null;
  /** Dominant model by output tokens. */
  model: string | null;
  /** Token counts; null when the source does not report them (Cursor). */
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  /** Null when not derivable: never invented. */
  costUsd: number | null;
  costSource: "reported" | "priced" | null;
  toolCalls: ToolCallStat[];
  startedAt: string | null;
  endedAt: string | null;
  activeMs: number | null;
  parseStats: ParseStats | null;
  /**
   * Request ids of the responses counted (Claude Code transcript and OTLP),
   * for the OTLP coverage check (capture design §7.1). Not stored.
   */
  requestIds?: string[];
  /** Responses counted per model, the coverage fallback when ids are missing. Not stored. */
  responsesByModel?: Record<string, number>;
  /**
   * OTLP only: the events cover every request the transcript lists for the
   * window, so their reported cost is the session's (§7.1). Not stored.
   */
  complete?: boolean;
}

export function emptyParseStats(): ParseStats {
  return { files: 0, linesRead: 0, malformed: 0, oversize: 0, outOfWindow: 0, skippedByType: {}, failed: false };
}

/** Total of the four token counts, or null when the source reports none. */
export function totalTokens(u: Pick<AgentUsage, "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens">): number | null {
  const parts = [u.inputTokens, u.outputTokens, u.cacheReadTokens, u.cacheWriteTokens];
  if (parts.every((p) => p === null)) return null;
  return parts.reduce<number>((sum, p) => sum + (p ?? 0), 0);
}
