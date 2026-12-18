import type { CostSource, SessionUsage } from "../api/types";

/** The short label every view shows next to a cost (capture design §9). */
export function costSourceLabel(u: Pick<SessionUsage, "cost_source" | "capture_source">): string {
  switch (u.cost_source) {
    case "reported":
      return "reported";
    case "priced":
      return "priced";
    case "manual":
      return "manual";
    case "estimated":
      return "estimated";
    case "unknown":
      return u.capture_source === "cursor" ? "not reported by Cursor" : "not reported";
    default:
      return "not recorded";
  }
}

const AGENT_NAME: Record<string, string> = {
  "claude-code-transcript": "Claude Code",
  "claude-code-otel": "Claude Code",
  codex: "Codex",
  gemini: "Gemini CLI",
  aider: "Aider",
  "cursor-hooks": "Cursor",
};

/** One sentence on where the cost came from, for the usage panel. */
export function costSourceNote(u: SessionUsage): string {
  const reporter = u.sources.find((s) => s.cost_source === "reported" && s.cost_usd !== null);
  switch (u.cost_source) {
    case "reported":
      return reporter?.source === "claude-code-otel"
        ? "Claude Code's own figure, received over OpenTelemetry for every request in the session."
        : `${AGENT_NAME[reporter?.source ?? ""] ?? "The agent"}'s own figure.`;
    case "priced":
      return "Transcript tokens priced at Anthropic's published per-model rates.";
    case "manual":
      return "From the token counts entered when the session ended.";
    case "estimated":
      return "Estimated from the size of the diff. Skry has no reader for this agent's records.";
    case "unknown":
      return u.capture_source === "cursor"
        ? "Cursor does not expose token counts or cost to hooks, so none is shown."
        : "The agent's records did not include a cost Skry can trust, so none is shown.";
    default:
      return "This session was recorded before Skry tracked where costs come from.";
  }
}

/** Colour of the cost-source tag: the agent's own numbers in gold, an estimate in copper. */
export function costSourceTone(source: CostSource | null): string {
  if (source === "reported" || source === "priced") return "var(--gold-bright)";
  if (source === "estimated") return "var(--copper)";
  if (source === "manual") return "var(--text-muted)";
  return "var(--text-dim)";
}

export function sourceName(source: string | null): string {
  if (source === null) return "no agent records";
  const names: Record<string, string> = {
    "claude-code-transcript": "Claude Code transcript",
    "claude-code-otel": "Claude Code OpenTelemetry",
    codex: "Codex session log",
    gemini: "Gemini CLI chat log",
    aider: "Aider chat history",
    "cursor-hooks": "Cursor hooks",
  };
  return names[source] ?? source;
}

export function formatTokens(n: number | null): string {
  return n === null ? "—" : n.toLocaleString("en-US");
}

/** Compact duration for tool time: 840 ms, 12.4 s, 3m 05s. */
export function formatMs(ms: number | null): string {
  if (ms === null) return "—";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return `${m}m ${String(s).padStart(2, "0")}s`;
}

export function formatUsd(v: number | null): string {
  if (v === null) return "—";
  return v >= 100 ? `$${v.toFixed(2)}` : `$${v.toFixed(4)}`;
}
