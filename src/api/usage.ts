/**
 * The usage shown for one session (capture design §9): the four token counts
 * of the preferred source, the session's cost with the rule that produced it,
 * the dominant model and the tool calls. Pure, so the dashboard's demo build
 * can use it too.
 */
import type { Session } from "../types";
import type { CostSource, SessionUsage, ToolCallRow, UsageSourceRow } from "./types";

/** Same preference as resolveCost's tokens: transcript, OTLP, then the other readers. */
const SOURCE_ORDER = ["claude-code-transcript", "claude-code-otel", "codex", "gemini", "aider", "cursor-hooks"];

const rank = (source: string): number => {
  const i = SOURCE_ORDER.indexOf(source);
  return i === -1 ? SOURCE_ORDER.length : i;
};

/** Cost source of a session scored before schema v5 recorded one. */
function legacyCostSource(s: Session): CostSource | null {
  if (s.cost_usd === null) return null;
  return s.cost_estimated === 1 ? "estimated" : "manual";
}

export function buildSessionUsage(session: Session, sources: readonly UsageSourceRow[], toolCalls: readonly ToolCallRow[]): SessionUsage {
  const usable = sources.filter((s) => s.parse_stats === null || !s.parse_stats.failed);
  const ordered = [...usable].sort((a, b) => rank(a.source) - rank(b.source));
  const tokenSource = ordered.find((s) => [s.input_tokens, s.output_tokens, s.cache_read_tokens, s.cache_write_tokens].some((t) => t !== null)) ?? null;
  const modelSource = ordered.find((s) => s.model !== null) ?? null;
  // One source's tool calls: OTLP tool events repeat the transcript's.
  const toolSources = [...new Set(toolCalls.map((t) => t.source))].sort((a, b) => rank(a) - rank(b));
  const toolSource = toolSources[0] ?? null;
  return {
    cost_usd: session.cost_usd,
    cost_source: session.cost_source ?? legacyCostSource(session),
    capture_source: session.capture_source ?? null,
    model: modelSource?.model ?? null,
    token_source: tokenSource?.source ?? null,
    input_tokens: tokenSource?.input_tokens ?? null,
    output_tokens: tokenSource?.output_tokens ?? null,
    cache_read_tokens: tokenSource?.cache_read_tokens ?? null,
    cache_write_tokens: tokenSource?.cache_write_tokens ?? null,
    sources: [...sources],
    tool_calls: toolSource === null ? [] : toolCalls.filter((t) => t.source === toolSource),
  };
}
