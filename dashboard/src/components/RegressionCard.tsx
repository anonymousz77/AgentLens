import type { Regression } from "../api/types";

const SEVERITY: Record<string, { label: string; color: string }> = {
  critical: { label: "Critical", color: "var(--red)" },
  high: { label: "High", color: "var(--red)" },
  medium: { label: "Medium", color: "var(--copper)" },
  low: { label: "Low", color: "var(--text-muted)" },
};

export default function RegressionCard({ regression }: { regression: Regression }) {
  const sev = SEVERITY[regression.severity] ?? SEVERITY["low"]!;
  return (
    <li className="py-3 px-4 space-y-2" style={{ borderBottom: "1px solid var(--border-muted)" }}>
      <div className="flex items-baseline gap-3">
        <span className="label shrink-0" style={{ color: sev.color, minWidth: "4.5rem" }}>
          {sev.label}
        </span>
        <p className="m-0" style={{ color: "var(--text-primary)" }}>
          {regression.description}
        </p>
      </div>
      {regression.file && (
        <p className="mono-sm m-0 truncate" style={{ color: "var(--text-muted)", paddingLeft: "5.25rem" }}>
          {regression.file}
        </p>
      )}
      {regression.hunk && (
        <pre
          className="mono-sm m-0 p-3 overflow-x-auto"
          style={{
            marginLeft: "5.25rem",
            background: "var(--bg-base)",
            border: "1px solid var(--border-muted)",
            color: "var(--text-muted)",
            fontSize: "11px",
            lineHeight: 1.7,
            maxHeight: "9rem",
          }}
        >
          {regression.hunk.trim()}
        </pre>
      )}
    </li>
  );
}
