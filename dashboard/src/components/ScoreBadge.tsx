interface Props {
  score: number | null;
  size?: "sm" | "md";
}

/** Score bands shared with the site: 80+ gold, 50–79 copper, below 50 red. */
export function scoreColor(score: number | null): string {
  if (score === null) return "var(--text-dim)";
  if (score >= 80) return "var(--score-hi)";
  if (score >= 50) return "var(--score-mid)";
  return "var(--score-lo)";
}

export function scoreBand(score: number | null): string {
  if (score === null) return "not scored";
  if (score >= 80) return "good";
  if (score >= 50) return "needs review";
  return "poor";
}

export default function ScoreBadge({ score, size = "md" }: Props) {
  const color = scoreColor(score);
  return (
    <span
      className="figure inline-flex items-center gap-2"
      style={{ color, fontSize: size === "sm" ? "13px" : "14px", minWidth: "2.75rem" }}
      title={`Score ${score ?? "n/a"} (${scoreBand(score)})`}
    >
      <span aria-hidden="true" style={{ width: 6, height: 6, background: color, transform: "rotate(45deg)", flexShrink: 0 }} />
      {score !== null ? Math.round(score) : "—"}
    </span>
  );
}
