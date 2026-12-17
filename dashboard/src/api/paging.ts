/**
 * Session list paging for the dashboard, a copy of src/api/paging.ts (the
 * CLI package and the dashboard build separately); src/api/paging.test.ts
 * runs the same cases against both, so they cannot drift apart.
 */
import type { SessionSummary } from "./types";

export const SESSION_SORT_KEYS = ["started_at", "score", "files_changed", "lines_added", "regressions_count"] as const;
export type SessionSortKey = (typeof SESSION_SORT_KEYS)[number];

export interface SessionPageQuery {
  limit: number;
  offset: number;
  sort: SessionSortKey;
  dir: "asc" | "desc";
  /** Case-insensitive substring of the agent name or session id ("" = all). */
  q: string;
}

export interface SessionPage {
  sessions: SessionSummary[];
  /** Sessions recorded in the repository. */
  total: number;
  /** Sessions matching `q`. */
  matched: number;
  offset: number;
  limit: number;
}

export const DEFAULT_PAGE_SIZE = 100;
export const MAX_PAGE_SIZE = 500;
const MAX_QUERY_LENGTH = 200;

export const DEFAULT_SESSION_QUERY: SessionPageQuery = {
  limit: DEFAULT_PAGE_SIZE,
  offset: 0,
  sort: "started_at",
  dir: "desc",
  q: "",
};

/** Reads a page request from query parameters; anything invalid falls back to the default. */
export function parseSessionPageQuery(params: URLSearchParams): SessionPageQuery {
  const int = (name: string, fallback: number, min: number, max: number): number => {
    const raw = params.get(name);
    const n = raw === null || raw.trim() === "" ? Number.NaN : Number(raw);
    return Number.isInteger(n) ? Math.min(max, Math.max(min, n)) : fallback;
  };
  const sort = params.get("sort");
  return {
    limit: int("limit", DEFAULT_PAGE_SIZE, 1, MAX_PAGE_SIZE),
    offset: int("offset", 0, 0, Number.MAX_SAFE_INTEGER),
    sort: (SESSION_SORT_KEYS as readonly string[]).includes(sort ?? "") ? (sort as SessionSortKey) : "started_at",
    dir: params.get("dir") === "asc" ? "asc" : "desc",
    q: (params.get("q") ?? "").trim().slice(0, MAX_QUERY_LENGTH),
  };
}

/** Query string for a page request (the inverse of parseSessionPageQuery). */
export function sessionPageSearch(query: SessionPageQuery): string {
  const params = new URLSearchParams({
    limit: String(query.limit),
    offset: String(query.offset),
    sort: query.sort,
    dir: query.dir,
  });
  if (query.q !== "") params.set("q", query.q);
  return params.toString();
}

/** Missing values sort lowest, as in SQL (first ascending, last descending). */
function compareNullable(a: string | number | null, b: string | number | null): number {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  return a < b ? -1 : 1;
}

/**
 * One page of an in-memory session list, ordered by `sort` then id in the
 * same direction, exactly as the database query orders it.
 */
export function pageSessions(all: readonly SessionSummary[], query: SessionPageQuery): SessionPage {
  const needle = query.q.toLowerCase();
  const matched = all.filter(
    (s) => needle === "" || (s.agent_name ?? "").toLowerCase().includes(needle) || s.id.toLowerCase().includes(needle)
  );
  const sign = query.dir === "asc" ? 1 : -1;
  matched.sort((a, b) => sign * (compareNullable(a[query.sort], b[query.sort]) || compareNullable(a.id, b.id)));
  return {
    sessions: matched.slice(query.offset, query.offset + query.limit),
    total: all.length,
    matched: matched.length,
    offset: query.offset,
    limit: query.limit,
  };
}

/**
 * Adds a fetched page to the rows already on screen. Offsets move when a
 * session is recorded between two requests, so the page can start with a
 * row already shown; those are skipped.
 */
export function appendPage(shown: readonly SessionSummary[], page: readonly SessionSummary[]): SessionSummary[] {
  const seen = new Set(shown.map((s) => s.id));
  return [...shown, ...page.filter((s) => !seen.has(s.id))];
}

/** Requests that reload the first `shown` rows (at least one page), each within the API's page limit. */
export function refreshPlan(shown: number): Array<{ offset: number; limit: number }> {
  const want = Math.max(shown, DEFAULT_PAGE_SIZE);
  const plan: Array<{ offset: number; limit: number }> = [];
  for (let offset = 0; offset < want; offset += MAX_PAGE_SIZE) {
    plan.push({ offset, limit: Math.min(MAX_PAGE_SIZE, want - offset) });
  }
  return plan;
}
