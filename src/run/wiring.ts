import { estimateCost } from "../cost/estimate";
import { totalTokens, type AgentUsage } from "../capture/usage";
import type { CostConfig } from "../types";

/** Which rule of the capture design (§9) gave a session its cost. */
export type CostSource = "reported" | "priced" | "manual" | "unknown" | "estimated";

export interface CostOpts {
  /** Tokens typed by the user (`--tokens-in` / `--tokens-out`). */
  tokensIn?: number;
  tokensOut?: number;
  linesAdded: number;
  linesRemoved: number;
  /** Usage read by the agent readers for this session. */
  usage?: readonly AgentUsage[];
  /**
   * An agent reader identified the session (a hook session, or
   * `skry run --agent` for a known agent) even if it found no usage: its cost
   * is then unknown, never estimated from the diff.
   */
  agentIdentified?: boolean;
}

export interface ResolvedCost {
  tokens: number | null;
  cost_usd: number | null;
  cost_estimated: 0 | 1;
  cost_source: CostSource;
}

/** Token preference (§9): transcript, else OTLP, else the other readers. */
const TOKEN_ORDER: ReadonlyArray<AgentUsage["source"]> = [
  "claude-code-transcript",
  "claude-code-otel",
  "codex",
  "gemini",
  "aider",
  "cursor-hooks",
];

function sumTokens(rows: readonly AgentUsage[]): number | null {
  let total: number | null = null;
  for (const r of rows) {
    const t = totalTokens(r);
    if (t !== null) total = (total ?? 0) + t;
  }
  return total;
}

function sumCost(rows: readonly AgentUsage[]): number | null {
  if (rows.length === 0) return null;
  let total = 0;
  for (const r of rows) {
    if (r.costUsd === null) return null;
    total += r.costUsd;
  }
  return total;
}

/**
 * Resolves a session's tokens and cost (capture design §9), in order:
 * 1. reported: complete OTLP for the window, else Aider's own session cost;
 * 2. priced: transcript tokens × the pricing table, every model known;
 * 3. manual: tokens typed by the user, at the configured blended rate;
 * 4. unknown (null): a session an agent reader identified, not covered above;
 * 5. estimated: from the diff, only for sessions no agent reader identified.
 * Tokens come from the transcript, else OTLP, else the other readers.
 */
export function resolveCost(opts: CostOpts, config: CostConfig): ResolvedCost {
  const usage = (opts.usage ?? []).filter((u) => u.parseStats === null || !u.parseStats.failed);
  const of = (source: AgentUsage["source"]) => usage.filter((u) => u.source === source);

  let tokens: number | null = null;
  for (const source of TOKEN_ORDER) {
    tokens = sumTokens(of(source));
    if (tokens !== null) break;
  }

  const otel = of("claude-code-otel");
  const otelCost = otel.length > 0 && otel.every((u) => u.complete === true && u.costSource === "reported") ? sumCost(otel) : null;
  if (otelCost !== null) return { tokens, cost_usd: otelCost, cost_estimated: 0, cost_source: "reported" };

  const aider = of("aider").filter((u) => u.costSource === "reported");
  const aiderCost = aider.length > 0 ? sumCost(aider) : null;
  if (aiderCost !== null) return { tokens, cost_usd: aiderCost, cost_estimated: 0, cost_source: "reported" };

  const transcript = of("claude-code-transcript");
  const priced = transcript.length > 0 && transcript.every((u) => u.costSource === "priced") ? sumCost(transcript) : null;
  if (priced !== null) return { tokens, cost_usd: priced, cost_estimated: 0, cost_source: "priced" };

  if (opts.tokensIn !== undefined && opts.tokensOut !== undefined) {
    const manual = opts.tokensIn + opts.tokensOut;
    return {
      tokens: tokens ?? manual,
      cost_usd: (manual / 1_000_000) * config.usd_per_million_tokens,
      cost_estimated: 0,
      cost_source: "manual",
    };
  }

  if (opts.agentIdentified === true || (opts.usage ?? []).length > 0) {
    return { tokens, cost_usd: null, cost_estimated: 0, cost_source: "unknown" };
  }

  const est = estimateCost({ lines_added: opts.linesAdded, lines_removed: opts.linesRemoved }, config);
  return { tokens: est.tokens, cost_usd: est.cost_usd, cost_estimated: 1, cost_source: "estimated" };
}
