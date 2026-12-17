import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { motion } from "framer-motion";
import { ChevronUp, ChevronDown, Search } from "lucide-react";
import { useAppStore } from "../store/app";
import ScoreBadge from "../components/ScoreBadge";
import EmptyState from "../components/EmptyState";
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

function formatDate(iso: string) {
  return new Date(iso).toLocaleString(undefined, {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
  });
}

function formatDuration(start: string, end: string | null) {
  if (!end) return "ongoing";
  const ms = new Date(end).getTime() - new Date(start).getTime();
  const mins = Math.floor(ms / 60000);
  if (mins < 1) return "<1m";
  if (mins < 60) return `${mins}m`;
  return `${Math.floor(mins / 60)}h ${mins % 60}m`;
}

function SortIcon({ col, sortKey, dir }: { col: SortKey; sortKey: SortKey; dir: "asc" | "desc" }) {
  if (col !== sortKey) return <ChevronDown size={11} style={{ color: "var(--text-dim)", opacity: 0.4 }} />;
  return dir === "asc"
    ? <ChevronUp size={11} style={{ color: "var(--text-muted)" }} />
    : <ChevronDown size={11} style={{ color: "var(--text-muted)" }} />;
}

const columns: { key: SortKey; label: string }[] = [
  { key: "score",             label: "Score" },
  { key: "started_at",        label: "Started" },
  { key: "files_changed",     label: "Files" },
  { key: "lines_added",       label: "+Lines" },
  { key: "regressions_count", label: "Regressions" },
];

const pageVariants = {
  initial: { opacity: 0, y: 10 },
  animate: { opacity: 1, y: 0, transition: { duration: 0.3, ease: [0.22, 1, 0.36, 1] } },
  exit: { opacity: 0, y: -4, transition: { duration: 0.18 } },
};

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

  const isEmpty = !loading.sessions && total === 0;

  if (isEmpty) return <EmptyState />;

  return (
    <motion.div
      variants={pageVariants}
      initial="initial"
      animate="animate"
      exit="exit"
      className="p-6 space-y-4 max-w-screen-xl mx-auto"
    >
      <div className="flex items-center justify-between gap-4">
        <div>
          <h1 className="text-base font-semibold" style={{ color: "var(--text-primary)" }}>
            Sessions
          </h1>
          <p className="text-sm" style={{ color: "var(--text-muted)" }} aria-live="polite">
            {page.matched} session{page.matched !== 1 ? "s" : ""}
            {query.trim() ? ` matching "${query.trim()}"` : ""}
          </p>
        </div>

        {/* Filter */}
        <div className="relative">
          <Search
            size={13}
            className="absolute left-2.5 top-1/2 -translate-y-1/2"
            style={{ color: "var(--text-dim)" }}
          />
          <input
            type="search"
            placeholder="Filter by agent or ID…"
            value={filter}
            onChange={(e) => {
              setFilter(e.target.value);
              setParams({ sort: sortKey, dir: sortDir, q: e.target.value });
            }}
            className="pl-8 pr-3 py-1.5 text-sm rounded"
            style={{
              background: "var(--bg-surface)",
              border: "1px solid var(--border)",
              color: "var(--text-primary)",
              outline: "none",
              width: "220px",
              fontFamily: "Hanken Grotesk, sans-serif",
            }}
            aria-label="Filter sessions"
          />
        </div>
      </div>

      <div className="surface overflow-hidden">
        <table className="w-full text-sm" aria-label="Sessions table">
          <thead>
            <tr style={{ borderBottom: "1px solid var(--border)" }}>
              {columns.map(({ key, label }) => (
                <th
                  key={key}
                  className="px-4 py-2.5 text-left"
                  style={{ whiteSpace: "nowrap" }}
                >
                  <button
                    onClick={() => setSort(key)}
                    className="flex items-center gap-1 label hover:opacity-80 transition-opacity"
                    style={{ cursor: "pointer" }}
                    aria-label={`Sort by ${label}`}
                  >
                    {label}
                    <SortIcon col={key} sortKey={sortKey} dir={sortDir} />
                  </button>
                </th>
              ))}
              <th className="px-4 py-2.5 text-left label">Agent</th>
              <th className="px-4 py-2.5 text-left label">Duration</th>
              <th className="px-4 py-2.5 text-left label">−Lines</th>
            </tr>
          </thead>
          <tbody>
            {page.rows.map((s, i) => (
              <motion.tr
                key={s.id}
                data-magnetic
                className="cursor-pointer"
                style={{ borderBottom: "1px solid var(--border-muted)" }}
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                transition={{ delay: Math.min(i * 0.025, 0.3) }}
                onClick={() => navigate(`/sessions/${s.id}`)}
                onMouseEnter={(e) => {
                  e.currentTarget.style.background = "var(--bg-raised)";
                  e.currentTarget.style.boxShadow  = "inset 3px 0 0 var(--score-hi)";
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.background = "";
                  e.currentTarget.style.boxShadow  = "";
                }}
                tabIndex={0}
                onKeyDown={(e) => e.key === "Enter" && navigate(`/sessions/${s.id}`)}
                aria-label={`Session ${s.id}`}
              >
                <td className="px-4 py-2.5">
                  <ScoreBadge score={s.score} size="sm" />
                </td>
                <td className="px-4 py-2.5 mono-sm" style={{ color: "var(--text-muted)" }}>
                  {formatDate(s.started_at)}
                </td>
                <td className="px-4 py-2.5 mono-sm tabular-nums" style={{ color: "var(--text-primary)" }}>
                  {s.files_changed}
                </td>
                <td className="px-4 py-2.5 mono-sm tabular-nums" style={{ color: "var(--score-hi)" }}>
                  +{s.lines_added}
                </td>
                <td
                  className="px-4 py-2.5 mono-sm tabular-nums"
                  style={{ color: s.regressions_count > 0 ? "var(--score-lo)" : "var(--text-dim)" }}
                >
                  {s.regressions_count}
                </td>
                <td className="px-4 py-2.5 text-sm" style={{ color: "var(--text-muted)" }}>
                  {s.agent_name ?? <span style={{ color: "var(--text-dim)" }}>unknown</span>}
                </td>
                <td className="px-4 py-2.5 mono-sm" style={{ color: "var(--text-dim)" }}>
                  {formatDuration(s.started_at, s.ended_at)}
                </td>
                <td className="px-4 py-2.5 mono-sm tabular-nums" style={{ color: "var(--score-lo)" }}>
                  −{s.lines_removed}
                </td>
              </motion.tr>
            ))}
          </tbody>
        </table>

        {page.rows.length === 0 && !page.loading && query.trim() && !page.error && (
          <div className="py-12 text-center text-sm" style={{ color: "var(--text-dim)" }}>
            No sessions match "{query.trim()}"
          </div>
        )}
        {page.error && (
          <div className="py-6 text-center text-sm" role="alert" style={{ color: "var(--score-lo)" }}>
            {page.error}
          </div>
        )}
      </div>

      {page.rows.length > 0 && (
        <div className="flex items-center justify-between gap-4 text-sm" style={{ color: "var(--text-muted)" }}>
          <span className="mono-sm tabular-nums">
            Showing {page.rows.length} of {page.matched}
          </span>
          {page.rows.length < page.matched && (
            <button
              type="button"
              onClick={page.loadMore}
              disabled={page.loading}
              className="px-3 py-1.5 rounded mono-sm"
              style={{
                background: "var(--bg-surface)",
                border: "1px solid var(--border)",
                color: "var(--text-primary)",
                cursor: page.loading ? "progress" : "pointer",
              }}
            >
              {page.loading ? "Loading…" : `Load ${Math.min(PAGE_SIZE, page.matched - page.rows.length)} more`}
            </button>
          )}
        </div>
      )}
    </motion.div>
  );
}
