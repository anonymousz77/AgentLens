import { lazy, Suspense } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useAppStore } from "../store/app";
import EmptyState from "../components/EmptyState";
import ScoreBadge, { scoreColor } from "../components/ScoreBadge";
import LoadingSpinner from "../components/LoadingSpinner";
import Icon from "../components/Icon";
import { formatCost, formatRelative } from "../lib/format";

const CLOUD = import.meta.env.VITE_DATA_SOURCE === "cloud";

// The charts library is the heaviest part of the page: load it after the
// numbers and tables are on screen. The panels keep their height meanwhile.
const ScoreChart = lazy(() => import("../charts/ScoreChart"));
const CoverageChart = lazy(() => import("../charts/CoverageChart"));

export default function Overview() {
  const sessions = useAppStore((s) => s.sessions);
  const stats = useAppStore((s) => s.stats);
  const loading = useAppStore((s) => s.loading);
  const error = useAppStore((s) => s.error);
  const fetchStats = useAppStore((s) => s.fetchStats);
  const fetchSessions = useAppStore((s) => s.fetchSessions);
  const navigate = useNavigate();

  if (!loading.sessions && !loading.stats && sessions.length === 0 && stats !== null) {
    return <EmptyState />;
  }

  const header = (
    <header className="space-y-2">
      <h1 className="page-title">Overview</h1>
      <p className="m-0" style={{ color: "var(--text-muted)" }}>
        How each recorded session left the codebase: score, regressions and cost.
      </p>
    </header>
  );

  if (stats === null && error !== null && !loading.stats) {
    return (
      <div className="wrap py-8 pb-24 space-y-6">
        {header}
        <div className="panel p-6 space-y-4" role="alert">
          <h2 className="m-0 text-lg font-semibold">The overview could not load</h2>
          <p className="m-0" style={{ color: "var(--text-muted)" }}>
            {CLOUD ? (
              <>The org may not exist, or you may need to sign in as one of its members.</>
            ) : (
              <>
                Check that <code className="mono-sm">skry dashboard</code> is still running, then try again.
              </>
            )}
            <span className="block mono-sm mt-2" style={{ color: "var(--text-dim)" }}>
              {error}
            </span>
          </p>
          <button
            type="button"
            className="btn"
            onClick={() => {
              void fetchSessions();
              void fetchStats();
            }}
          >
            Try again
          </button>
        </div>
      </div>
    );
  }

  if (stats === null) {
    return (
      <div className="wrap py-8 pb-24 space-y-8">
        {header}
        <div className="flex items-center justify-center" style={{ height: "50vh" }}>
          <LoadingSpinner size={28} label="Loading overview" />
        </div>
      </div>
    );
  }

  const recent = sessions.slice(0, 12);
  const flagged = sessions.filter((s) => s.regressions_count > 0).slice(0, 5);
  const avg = stats.avg_score === null ? null : Math.round(stats.avg_score);

  const summary: Array<{ label: string; value: string; color?: string }> = [
    { label: "Sessions", value: String(stats.sessions_count) },
    { label: "Average score", value: avg === null ? "—" : String(avg), color: scoreColor(avg) },
    { label: "Regressions caught", value: String(stats.total_regressions_caught) },
    { label: "Average cost", value: formatCost(stats.avg_cost_usd) },
    { label: "Average tokens", value: stats.avg_tokens === null ? "—" : Math.round(stats.avg_tokens).toLocaleString() },
  ];

  return (
    <div className="wrap py-8 pb-24 space-y-8">
      {header}

      <dl className="grid grid-cols-2 md:grid-cols-5 gap-px m-0 [&>div:last-child]:col-span-2 md:[&>div:last-child]:col-span-1" style={{ background: "var(--border)", border: "1px solid var(--border)" }}>
        {summary.map((s) => (
          <div key={s.label} className="px-4 py-3" style={{ background: "var(--bg-surface)" }}>
            <dt className="label">{s.label}</dt>
            <dd className="figure m-0 mt-1 text-xl" style={{ color: s.color ?? "var(--text-primary)" }}>
              {s.value}
            </dd>
          </div>
        ))}
      </dl>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
        <section className="panel" aria-labelledby="score-trend">
          <div className="panel-head">
            <h2 id="score-trend" className="label" style={{ color: "var(--text-muted)" }}>
              Score per session
            </h2>
            <span className="mono-sm" style={{ color: "var(--text-dim)" }}>
              dot colour = band
            </span>
          </div>
          <div className="p-4" style={{ height: 260 }}>
            <Suspense fallback={null}>
              <ScoreChart data={stats.score_over_time} />
            </Suspense>
          </div>
        </section>
        <section className="panel" aria-labelledby="coverage-trend">
          <div className="panel-head">
            <h2 id="coverage-trend" className="label" style={{ color: "var(--text-muted)" }}>
              Coverage
            </h2>
          </div>
          <div className="p-4" style={{ height: 260 }}>
            <Suspense fallback={null}>
              <CoverageChart data={stats.coverage_over_time} />
            </Suspense>
          </div>
        </section>
      </div>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)] items-start">
        <section className="panel" aria-labelledby="recent-heading">
          <div className="panel-head">
            <h2 id="recent-heading" className="label" style={{ color: "var(--text-muted)" }}>
              Recent sessions
            </h2>
            <Link to="/app/sessions" className="inline-flex items-center gap-1 text-sm no-underline" style={{ color: "var(--gold-bright)" }}>
              All sessions
              <Icon name="right" size={13} />
            </Link>
          </div>
          <div className="overflow-x-auto">
            <table className="data-table">
              <thead>
                <tr>
                  <th className="label">Score</th>
                  <th className="label">Session</th>
                  <th className="label">Agent</th>
                  <th className="label">Change</th>
                  <th className="label">Regressions</th>
                  <th className="label">When</th>
                </tr>
              </thead>
              <tbody>
                {recent.map((s) => (
                  <tr
                    key={s.id}
                    className="row-link"
                    tabIndex={0}
                    onClick={() => navigate(`/app/sessions/${s.id}`)}
                    onKeyDown={(e) => e.key === "Enter" && navigate(`/app/sessions/${s.id}`)}
                  >
                    <td>
                      <ScoreBadge score={s.score} size="sm" />
                    </td>
                    <td className="mono-sm whitespace-nowrap">
                      <Link to={`/app/sessions/${s.id}`} tabIndex={-1} className="no-underline" style={{ color: "var(--text-primary)" }}>
                        {s.id}
                      </Link>
                    </td>
                    <td className="whitespace-nowrap" style={{ color: "var(--text-muted)" }}>
                      {s.agent_name ?? "unknown"}
                    </td>
                    <td className="mono-sm whitespace-nowrap">
                      <span style={{ color: "var(--text-dim)" }}>{s.files_changed} files </span>
                      <span style={{ color: "var(--gold-bright)" }}>+{s.lines_added}</span>{" "}
                      <span style={{ color: "var(--text-dim)" }}>−{s.lines_removed}</span>
                    </td>
                    <td className="figure" style={{ color: s.regressions_count > 0 ? "var(--text-primary)" : "var(--text-dim)" }}>
                      {s.regressions_count}
                    </td>
                    <td className="mono-sm whitespace-nowrap" style={{ color: "var(--text-dim)" }}>
                      {formatRelative(s.started_at)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section className="panel" aria-labelledby="flagged-heading">
          <div className="panel-head">
            <h2 id="flagged-heading" className="label" style={{ color: "var(--text-muted)" }}>
              Needs a look
            </h2>
          </div>
          {flagged.length === 0 ? (
            <p className="px-4 py-4 m-0 text-sm" style={{ color: "var(--text-muted)" }}>
              No recent session introduced a regression.
            </p>
          ) : (
            <ul className="m-0 p-0 list-none">
              {flagged.map((s) => (
                <li key={s.id} style={{ borderTop: "1px solid var(--border-muted)" }}>
                  <Link
                    to={`/app/sessions/${s.id}`}
                    className="row-link grid grid-cols-[auto_minmax(0,1fr)_auto] gap-3 items-baseline px-4 py-3 no-underline"
                    style={{ color: "inherit" }}
                  >
                    <ScoreBadge score={s.score} size="sm" />
                    <span className="min-w-0">
                      <span className="mono-sm block" style={{ color: "var(--text-primary)" }}>
                        {s.id}
                      </span>
                      <span className="text-sm block truncate" style={{ color: "var(--text-muted)" }}>
                        {s.task ?? "No task recorded"}
                      </span>
                    </span>
                    <span className="text-sm whitespace-nowrap" style={{ color: "var(--text-primary)" }}>
                      {s.regressions_count} {s.regressions_count === 1 ? "regression" : "regressions"}
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}
