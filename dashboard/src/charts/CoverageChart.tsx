import {
  ResponsiveContainer,
  AreaChart,
  Area,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
} from "recharts";
import type { CoverageOverTimePoint } from "../api/types";

interface Props {
  data: CoverageOverTimePoint[];
}

function formatDate(iso: string) {
  return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function CustomTooltip({ active, payload, label }: any) {
  if (!active || !payload?.length) return null;
  const cov = payload[0]?.value as number | null;
  return (
    <div
      className="px-3 py-2"
      style={{
        background: "var(--bg-surface)",
        border: "1px solid var(--border-strong)",
        fontFamily: "var(--font-mono)",
        fontSize: "12px",
      }}
    >
      <p style={{ color: "var(--text-muted)", marginBottom: "2px" }}>{formatDate(label as string)}</p>
      <p style={{ color: "var(--text-primary)" }}>
        Coverage: {cov !== null ? `${cov.toFixed(1)}%` : "—"}
      </p>
    </div>
  );
}

export default function CoverageChart({ data }: Props) {
  const hasData = data.some((d) => d.coverage_pct !== null);

  if (!hasData || data.length < 2) {
    return (
      <div className="flex items-center justify-center h-full" style={{ color: "var(--text-dim)", fontSize: "13px" }}>
        No coverage data
      </div>
    );
  }

  const chartData = data.map((d) => ({ ...d, value: d.coverage_pct }));

  return (
    <ResponsiveContainer width="100%" height="100%">
      <AreaChart data={chartData} margin={{ top: 8, right: 24, bottom: 0, left: -16 }}>
        <CartesianGrid stroke="var(--border)" strokeDasharray="2 4" vertical={false} />
        <XAxis
          dataKey="started_at"
          tickFormatter={formatDate}
          minTickGap={28}
          interval="preserveStartEnd"
          tick={{ fill: "var(--text-dim)", fontSize: 11, fontFamily: "var(--font-mono)" }}
          axisLine={false}
          tickLine={false}
        />
        <YAxis
          domain={[0, 100]}
          tickFormatter={(v: number) => `${v}%`}
          tick={{ fill: "var(--text-dim)", fontSize: 11, fontFamily: "var(--font-mono)" }}
          axisLine={false}
          tickLine={false}
        />
        <Tooltip content={<CustomTooltip />} />
        <Area
          type="monotone"
          dataKey="value"
          stroke="var(--text-muted)"
          strokeWidth={1.5}
          fill="transparent"
          dot={{ r: 2.5, fill: "var(--text-primary)", strokeWidth: 0 }}
          activeDot={{ r: 4, fill: "var(--gold-bright)", strokeWidth: 0 }}
          connectNulls
          isAnimationActive={false}
        />
      </AreaChart>
    </ResponsiveContainer>
  );
}
