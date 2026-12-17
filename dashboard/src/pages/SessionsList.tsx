import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { useAppStore } from "../store/app";
import ScoreBadge from "../components/ScoreBadge";
import EmptyState from "../components/EmptyState";
import Icon from "../components/Icon";
import { formatDuration, formatShortDate } from "../lib/format";
import { fetchSessionPage } from "../api/client";
import { SESSION_SORT_KEYS, appendPage, refreshPlan, type SessionPageQuery, type SessionSortKey } from "../api/paging";
import type { SessionSummary } from "../api/types";

type SortKey = SessionSortKey;

/** Rows fetched per request; "Load more" appends the next page. */
const PAGE_SIZE = 100;
/** Typing pause before the filter is sent to the server. */
const FILTER_DEBOUNCE_MS = 200;

function useDebounced<T>(value: T, ms: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return debounced;
}

/**
 * Sessions sorted and filtered by the server, one page at a time. A change of
 * sort or filter starts again from the first page; a change of `refreshKey`
 * reloads every row on screen in place. A response to an older request is
 * ignored.
 */
function usePagedSessions(sort: SortKey, dir: "asc" | "desc", q: string, refreshKey: number) {
  const [rows, setRows] = useState<SessionSummary[]>([]);
  const [matched, setMatched] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);
  const shown = useRef(0);
  shown.current = rows.length;
  // Rows the user has asked for, including a "Load more" still in flight, so
  // a reload that supersedes that request fetches its page too.
  const wanted = useRef(0);

  /** Runs one request sequence; a newer sequence makes an older one's results void. */
  const run = useCallback(
    async (fetchRows: (query: Omit<SessionPageQuery, "offset" | "limit">) => Promise<{ rows: SessionSummary[]; matched: number }>, merge: boolean) => {
      const request = ++latest.current;
      setLoading(true);
      setError(null);
      try {
        const out = await fetchRows({ sort, dir, q: q.trim() });
        if (request !== latest.current) return;
        setRows((prev) => (merge ? appendPage(prev, out.rows) : out.rows));
        setMatched(out.matched);
      } catch (err) {
        if (request !== latest.current) return;
        setError(err instanceof Error ? err.message : "Failed to load sessions");
      } finally {
        if (request === latest.current) setLoading(false);
      }
    },
    [sort, dir, q]
  );

  const loadPage = useCallback(
    (offset: number) => {
      wanted.current = offset + PAGE_SIZE;
      return run(async (query) => {
        const page = await fetchSessionPage({ ...query, limit: PAGE_SIZE, offset });
        return { rows: page.sessions, matched: page.matched };
      }, offset > 0);
    },
    [run]
  );

  // Every row already on screen is reloaded, so a refresh shows updated
  // scores without collapsing what "Load more" added.
  const reload = useCallback(
    () =>
      run(async (query) => {
        let all: SessionSummary[] = [];
        let matchedNow = 0;
        for (const part of refreshPlan(Math.max(shown.current, wanted.current))) {
          const page = await fetchSessionPage({ ...query, ...part });
          all = appendPage(all, page.sessions);
          matchedNow = page.matched;
          if (page.sessions.length < part.limit) break;
        }
        return { rows: all, matched: matchedNow };
      }, false),
    [run]
  );

  // A new sort or filter starts again from the first page.
  useEffect(() => {
    void loadPage(0);
  }, [loadPage]);

  // The store fetched sessions again (window focus, new data): reload in place.
  const firstKey = useRef(refreshKey);
  useEffect(() => {
    if (refreshKey === firstKey.current) return;
    firstKey.current = refreshKey;
    void reload();
  }, [refreshKey, reload]);

  return { rows, matched, loading, error, loadMore: () => void loadPage(rows.length) };
}

function SortIcon({ active, dir }: { active: boolean; dir: "asc" | "desc" }) {
  return (
    <span aria-hidden="true" style={{ color: active ? "var(--gold-bright)" : "var(--text-dim)", opacity: active ? 1 : 0.5, display: "inline-flex" }}>
      <Icon name={active && dir === "asc" ? "up" : "down"} size={12} />
    </span>
  );
}

/** Table columns in display order; `sort` marks the ones the server can sort by. */
const columns: { id: string; label: string; sort?: SortKey; numeric?: boolean }[] = [
  { id: "score", label: "Score", sort: "score" },
  { id: "session", label: "Session" },
  { id: "agent", label: "Agent" },
  { id: "started", label: "Started", sort: "started_at" },
  { id: "files", label: "Files", sort: "files_changed", numeric: true },
  { id: "lines", label: "Lines", sort: "lines_added", numeric: true },
  { id: "regressions", label: "Regressions", sort: "regressions_count", numeric: true },
  { id: "duration", label: "Duration" },
];

export default function SessionsList() {
  const total = useAppStore((s) => s.sessionsTotal);
  const loading = useAppStore((s) => s.loading);
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();

  const sortParam = params.get("sort");
  const sortKey: SortKey = (SESSION_SORT_KEYS as readonly string[]).includes(sortParam ?? "")
    ? (sortParam as SortKey)
    : "started_at";
  const sortDir = params.get("dir") === "asc" ? "asc" : "desc";
  const [filter, setFilter] = useState(params.get("q") ?? "");
  const query = useDebounced(filter, FILTER_DEBOUNCE_MS);
  const sessionsVersion = useAppStore((s) => s.sessionsVersion);
  const page = usePagedSessions(sortKey, sortDir, query, sessionsVersion);

  function setSort(key: SortKey) {
    const newDir = sortKey === key && sortDir === "desc" ? "asc" : "desc";
    setParams({ sort: key, dir: newDir, q: filter });
  }

  useEffect(() => {
    document.title = "Sessions · Skry";
    return () => {
      document.title = "Skry dashboard";
    };
  }, []);

  if (!loading.sessions && total === 0) return <EmptyState />;

  const open = (id: string) => navigate(`/app/sessions/${id}`);

  return (
    <div className="wrap py-8 pb-24 space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div className="space-y-2">
          <h1 className="page-title">Sessions</h1>
          <p className="m-0" style={{ color: "var(--text-muted)" }} aria-live="polite">
            {page.matched} session{page.matched !== 1 ? "s" : ""}
            {query.trim() ? ` matching “${query.trim()}”` : " recorded"}
          </p>
        </div>
        <label className="relative block w-full sm:w-72">
          <span className="sr-only">Filter sessions by agent or session id</span>
          <span className="absolute left-3 top-1/2 -translate-y-1/2 inline-flex" style={{ color: "var(--text-dim)" }} aria-hidden="true">
            <Icon name="search" size={14} />
          </span>
          <input
            type="search"
            placeholder="Filter by agent or session id"
            value={filter}
            onChange={(e) => {
              setFilter(e.target.value);
              setParams({ sort: sortKey, dir: sortDir, q: e.target.value });
            }}
            className="input w-full pl-9"
          />
        </label>
      </header>

      <div className="panel overflow-x-auto">
        <table className="data-table" aria-label="Sessions" aria-busy={page.loading}>
          <thead>
            <tr>
              {columns.map(({ id, label, sort, numeric }) =>
                sort ? (
                  <th
                    key={id}
                    aria-sort={sortKey === sort ? (sortDir === "asc" ? "ascending" : "descending") : "none"}
                    className={numeric ? "text-right" : undefined}
                  >
                    <button
                      type="button"
                      onClick={() => setSort(sort)}
                      className="label inline-flex items-center gap-1"
                      style={{ background: "none", border: 0, padding: 0, cursor: "pointer", color: sortKey === sort ? "var(--text-primary)" : undefined }}
                    >
                      {label}
                      <SortIcon active={sortKey === sort} dir={sortDir} />
                    </button>
                  </th>
                ) : (
                  <th key={id} className="label">
                    {label}
                  </th>
                ),
              )}
            </tr>
          </thead>
          <tbody>
            {page.rows.map((s) => (
              <tr key={s.id} className="row-link" tabIndex={0} onClick={() => open(s.id)} onKeyDown={(e) => e.key === "Enter" && open(s.id)}>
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
                <td className="mono-sm whitespace-nowrap" style={{ color: "var(--text-muted)" }}>
                  {formatShortDate(s.started_at)}
                </td>
                <td className="figure text-right" style={{ color: "var(--text-primary)" }}>
                  {s.files_changed}
                </td>
                <td className="mono-sm text-right whitespace-nowrap">
                  <span style={{ color: "var(--gold-bright)" }}>+{s.lines_added}</span>{" "}
                  <span style={{ color: "var(--text-dim)" }}>−{s.lines_removed}</span>
                </td>
                <td className="figure text-right" style={{ color: s.regressions_count > 0 ? "var(--text-primary)" : "var(--text-dim)" }}>
                  {s.regressions_count}
                </td>
                <td className="mono-sm whitespace-nowrap" style={{ color: "var(--text-dim)" }}>
                  {formatDuration(s.started_at, s.ended_at)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>

        {page.rows.length === 0 && !page.loading && query.trim() && !page.error && (
          <p className="py-12 text-center m-0" style={{ color: "var(--text-muted)" }}>
            No sessions match “{query.trim()}”.
          </p>
        )}
        {page.error && (
          <p className="py-6 text-center m-0" role="alert" style={{ color: "var(--red)" }}>
            {page.error}
          </p>
        )}
      </div>

      {page.rows.length > 0 && (
        <div className="flex items-center justify-between gap-4 text-sm" style={{ color: "var(--text-muted)" }}>
          <span className="mono-sm">
            Showing {page.rows.length} of {page.matched}
          </span>
          {page.rows.length < page.matched && (
            <button type="button" onClick={page.loadMore} disabled={page.loading} className="btn">
              {page.loading ? "Loading…" : `Load ${Math.min(PAGE_SIZE, page.matched - page.rows.length)} more`}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
