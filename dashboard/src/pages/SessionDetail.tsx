import { useEffect } from "react";
import { Link, useParams } from "react-router-dom";
import { useAppStore } from "../store/app";
import { scoreBand, scoreColor } from "../components/ScoreBadge";
import RegressionCard from "../components/RegressionCard";
import CheckDeltaRow from "../components/CheckDeltaRow";
import DiffViewer from "../components/DiffViewer";
import EventPanel from "../components/EventPanel";
import LoadingSpinner from "../components/LoadingSpinner";
import Icon from "../components/Icon";
import UsagePanel from "../components/UsagePanel";
import { costSourceLabel, formatUsd } from "../lib/usage";
import { formatDuration, formatShortDate, signed } from "../lib/format";

function BackLink() {
  return (
    <Link to="/app/sessions" className="inline-flex items-center gap-2 text-sm no-underline" style={{ color: "var(--text-muted)" }}>
      <Icon name="back" size={14} />
      All sessions
    </Link>
  );
}

export default function SessionDetail() {
  const { id } = useParams<{ id: string }>();
  const fetchDetail = useAppStore((s) => s.fetchDetail);
  const detail = useAppStore((s) => s.detail);
  const detailId = useAppStore((s) => s.detailId);
  const loading = useAppStore((s) => s.loading);
  const error = useAppStore((s) => s.error);

  useEffect(() => {
    if (id) void fetchDetail(id);
  }, [id, fetchDetail]);

  useEffect(() => {
    document.title = id ? `${id} · Skry` : "Session · Skry";
    return () => {
      document.title = "Skry dashboard";
    };
  }, [id]);

  const isLoading = loading.detail || (id !== undefined && detailId !== id && !error);

  if (isLoading) {
    return (
      <div className="flex items-center justify-center" style={{ height: "60vh" }}>
        <LoadingSpinner size={28} label="Loading session" />
      </div>
    );
  }

  if (error || !detail) {
    return (
      <div className="wrap py-16 space-y-4">
        <BackLink />
        <h1 className="page-title">Session not found</h1>
        <p role="alert" style={{ color: "var(--text-muted)" }}>
          {error ?? `No session with id ${id ?? ""} is recorded here.`}
        </p>
      </div>
    );
  }

  const { session, diff, deltas, regressions, score_breakdown, score } = detail;
  const tone = scoreColor(score);

  const meta: Array<{ label: string; value: string; mono?: boolean }> = [
    { label: "Agent", value: session.agent_name ?? "unknown" },
    { label: "Started", value: formatShortDate(session.started_at) },
    { label: "Duration", value: formatDuration(session.started_at, session.ended_at) },
    { label: "Base", value: session.git_base_sha?.slice(0, 12) ?? "—", mono: true },
    { label: "Head", value: session.git_head_sha?.slice(0, 12) ?? "—", mono: true },
    ...(session.tokens !== null ? [{ label: "Tokens", value: session.tokens.toLocaleString("en-US"), mono: true }] : []),
    {
      label: "Cost",
      value: detail.usage.cost_usd === null ? costSourceLabel(detail.usage) : `${formatUsd(detail.usage.cost_usd)} ${costSourceLabel(detail.usage)}`,
      mono: detail.usage.cost_usd !== null,
    },
  ];

  return (
    <div className="wrap py-8 pb-24 space-y-8">
      <BackLink />

      <header className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_auto] items-end border-b pb-6" style={{ borderColor: "var(--border)" }}>
        <div className="space-y-3 min-w-0">
          <h1 className="page-title figure" style={{ fontFamily: "var(--font-mono)", textTransform: "none", letterSpacing: 0 }}>
            {session.id}
          </h1>
          <p className="m-0 max-w-[70ch]" style={{ color: session.task ? "var(--text-primary)" : "var(--text-dim)" }}>
            {session.task ?? "No task description recorded."}
          </p>
        </div>
        <div className="flex items-end gap-4">
          <div className="text-right">
            <p className="label m-0">Score</p>
            <p className="m-0 text-sm" style={{ color: tone }}>
              {scoreBand(score)}
            </p>
          </div>
          <p className="figure m-0 leading-none" style={{ color: tone, fontSize: "clamp(3.5rem, 2.5rem + 3vw, 5rem)", fontWeight: 500 }}>
            {score ?? "—"}
          </p>
        </div>
      </header>

      {/* Rules come from each cell's right and bottom edge, so a part-filled last row leaves no empty tile. */}
      <dl className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 m-0 overflow-hidden" style={{ background: "var(--bg-surface)", border: "1px solid var(--border)" }}>
        {meta.map((m) => (
          <div key={m.label} className="px-4 py-3 min-w-0" style={{ boxShadow: "1px 0 0 var(--border), 0 1px 0 var(--border)" }}>
            <dt className="label">{m.label}</dt>
            <dd className={`m-0 mt-1 truncate ${m.mono ? "mono-sm" : "text-sm"}`} style={{ color: "var(--text-primary)" }} title={m.value}>
              {m.value}
            </dd>
          </div>
        ))}
      </dl>

      <EventPanel detail={detail}>
        <section className="border-t" style={{ borderColor: "var(--border)" }} aria-labelledby="checks-heading">
          <h2 id="checks-heading" className="label px-4 pt-3 pb-2 m-0">
            Checks, before and after
          </h2>
          {deltas.length === 0 ? (
            <p className="px-4 pb-4 m-0 text-sm" style={{ color: "var(--text-muted)" }}>
              No checks ran for this session.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="data-table">
                <thead>
                  <tr>
                    <th className="label">Check</th>
                    <th className="label">Before</th>
                    <th className="label">After</th>
                    <th className="label text-right">Change</th>
                  </tr>
                </thead>
                <tbody>
                  {deltas.map((d) => (
                    <CheckDeltaRow key={d.kind} delta={d} />
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </EventPanel>

      <section className="panel" aria-labelledby="breakdown-heading">
        <div className="panel-head">
          <h2 id="breakdown-heading" className="label" style={{ color: "var(--text-muted)" }}>
            Score breakdown
          </h2>
          <span className="mono-sm" style={{ color: "var(--text-dim)" }}>
            {score_breakdown.length === 0 ? "no deductions" : `${score_breakdown.length} ${score_breakdown.length === 1 ? "adjustment" : "adjustments"}`}
          </span>
        </div>
        {/* Read left to right as the arithmetic: start, each adjustment, result. */}
        <ol className="grid grid-cols-2 sm:grid-cols-[repeat(auto-fit,minmax(9.5rem,1fr))] m-0 p-0 list-none overflow-hidden">
          {[{ reason: "Start", delta: 100, start: true }, ...score_breakdown.map((b) => ({ ...b, start: false }))].map((item, i) => (
            <li key={i} className="px-4 py-3 min-w-0" style={{ boxShadow: "1px 0 0 var(--border), 0 1px 0 var(--border)" }}>
              <p className="m-0 text-xs" style={{ color: "var(--text-muted)" }}>{item.reason}</p>
              <p className="figure m-0 mt-1 text-lg" style={{ color: item.start ? "var(--text-primary)" : item.delta < 0 ? "var(--text-primary)" : "var(--gold-bright)" }}>
                {item.start ? "100" : signed(item.delta)}
              </p>
            </li>
          ))}
          <li className="px-4 py-3 min-w-0" style={{ boxShadow: "1px 0 0 var(--border), 0 1px 0 var(--border)", background: "var(--bg-overlay)" }}>
            <p className="m-0 text-xs" style={{ color: "var(--text-primary)", fontWeight: 600 }}>Score</p>
            <p className="figure m-0 mt-1 text-lg" style={{ color: tone, fontWeight: 600 }}>
              {score ?? "—"}
            </p>
          </li>
        </ol>
      </section>

      <section className="panel" aria-labelledby="regressions-heading">
        <div className="panel-head">
          <h2 id="regressions-heading" className="label" style={{ color: "var(--text-muted)" }}>
            Regressions
          </h2>
          <span className="figure text-sm" style={{ color: regressions.length ? "var(--text-primary)" : "var(--text-dim)" }}>
            {regressions.length}
          </span>
        </div>
        {regressions.length === 0 ? (
          <p className="px-4 py-4 m-0 text-sm" style={{ color: "var(--text-muted)" }}>
            None detected. No check got worse in this session.
          </p>
        ) : (
          <ul className="m-0 p-0 list-none">
            {regressions.map((r) => (
              <RegressionCard key={r.id} regression={r} />
            ))}
          </ul>
        )}
      </section>

      <UsagePanel usage={detail.usage} />

      <section className="panel" aria-labelledby="diff-heading">
        <div className="panel-head">
          <h2 id="diff-heading" className="label" style={{ color: "var(--text-muted)" }}>
            Diff
          </h2>
          {diff !== null && (
            <span className="mono-sm">
              <span style={{ color: "var(--text-dim)" }}>{diff.files_changed} files </span>
              <span style={{ color: "var(--gold-bright)" }}>+{diff.lines_added}</span>{" "}
              <span style={{ color: "var(--text-dim)" }}>−{diff.lines_removed}</span>
            </span>
          )}
        </div>
        <div className="p-3">
          <DiffViewer patch={diff?.patch ?? null} />
        </div>
      </section>
    </div>
  );
}
