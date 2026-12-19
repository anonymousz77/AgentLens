import {
  ResponsiveContainer,
  AreaChart,
  Area,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
} from "recharts";
import type { ScoreOverTimePoint } from "../api/types";
import { scoreColor } from "../components/ScoreBadge";

interface Props {
  data: ScoreOverTimePoint[];
}

function formatDate(iso: string) {
  return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function CustomTooltip({ active, payload, label }: any) {
  if (!active || !payload?.length) return null;
  const score = payload[0]?.value as number | null;
  return (
    <div
      className="px-3 py-2 text-sm"
      style={{
        background: "var(--bg-surface)",
        border: "1px solid var(--border-strong)",
        fontFamily: "var(--font-mono)",
        fontSize: "12px",
      }}
    >
      <p style={{ color: "var(--text-muted)", marginBottom: "2px" }}>{formatDate(label as string)}</p>
      <p style={{ color: scoreColor(score) }}>Score: {score ?? "—"}</p>
    </div>
  );
}

export default function ScoreChart({ data }: Props) {
  if (data.length < 2) {
    return (
      <div className="flex items-center justify-center h-full" style={{ color: "var(--text-dim)", fontSize: "13px" }}>
        Not enough data
      </div>
    );
  }

  return (
    <ResponsiveContainer width="100%" height="100%">
      <AreaChart data={data} margin={{ top: 8, right: 24, bottom: 0, left: -16 }}>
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
          tick={{ fill: "var(--text-dim)", fontSize: 11, fontFamily: "var(--font-mono)" }}
          axisLine={false}
          tickLine={false}
        />
        <Tooltip content={<CustomTooltip />} />
        <Area
          type="monotone"
          dataKey="score"
          stroke="var(--gold-deep)"
          strokeWidth={1.5}
          fill="var(--gold-wash)"
          dot={(props: { cx?: number; cy?: number; index?: number; payload?: ScoreOverTimePoint }) => (
            <circle
              key={props.index}
              cx={props.cx}
              cy={props.cy}
              r={3}
              style={{ fill: scoreColor(props.payload?.score ?? null) }}
              stroke="none"
            />
          )}
          activeDot={{ r: 5, fill: "var(--gold-bright)", strokeWidth: 0 }}
          connectNulls
          isAnimationActive={false}
        />
      </AreaChart>
    </ResponsiveContainer>
  );
}
