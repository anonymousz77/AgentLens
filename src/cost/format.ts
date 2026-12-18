import type { CostSource } from "../run/wiring";

/** Human labels for the cost sources (capture design §9), as every view shows them. */
export const COST_SOURCE_LABEL: Record<CostSource, string> = {
  reported: "reported",
  priced: "priced",
  manual: "manual",
  unknown: "not reported",
  estimated: "estimated",
};

/** One-line cost for terminal output, e.g. "$0.4210 (priced, 1,234 tokens)" or "~$0.0123 est. (760 tokens)". */
export function formatCostLine(r: { cost_usd: number | null; cost_source: CostSource; tokens: number | null }): string {
  const tokens = r.tokens === null ? "" : `${r.tokens.toLocaleString("en-US")} tokens`;
  if (r.cost_usd === null) return `unknown (${COST_SOURCE_LABEL[r.cost_source]}${tokens ? `, ${tokens}` : ""})`;
  if (r.cost_source === "estimated") return `~$${r.cost_usd.toFixed(4)} est.${tokens ? ` (${tokens})` : ""}`;
  return `$${r.cost_usd.toFixed(4)} (${COST_SOURCE_LABEL[r.cost_source]}${tokens ? `, ${tokens}` : ""})`;
}
