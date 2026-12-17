import { create } from "zustand";
import type { AgentStats, SessionDetail, SessionSummary } from "../api/types";
import * as client from "../api/client";
import { DEFAULT_SESSION_QUERY } from "../api/paging";

/** Most recent sessions kept for the overview (recent list and constellation). */
export const RECENT_SESSIONS = 200;

interface LoadingState {
  sessions: boolean;
  stats: boolean;
  detail: boolean;
}

interface AppState {
  /** The most recent sessions (at most RECENT_SESSIONS), newest first. */
  sessions: SessionSummary[];
  /** Sessions recorded in the repository. */
  sessionsTotal: number;
  /** Counts successful session fetches, so views that page on their own know when to reload. */
  sessionsVersion: number;
  stats: AgentStats | null;
  detail: SessionDetail | null;
  detailId: string | null;
  loading: LoadingState;
  error: string | null;
  fetchSessions: () => Promise<void>;
  fetchStats: () => Promise<void>;
  fetchDetail: (id: string) => Promise<void>;
  clearDetail: () => void;
}

export const useAppStore = create<AppState>((set, get) => ({
  sessions: [],
  sessionsTotal: 0,
  sessionsVersion: 0,
  stats: null,
  detail: null,
  detailId: null,
  loading: { sessions: false, stats: false, detail: false },
  error: null,

  fetchSessions: async () => {
    if (get().loading.sessions) return;
    set((s) => ({ loading: { ...s.loading, sessions: true }, error: null }));
    try {
      const page = await client.fetchSessionPage({ ...DEFAULT_SESSION_QUERY, limit: RECENT_SESSIONS });
      set((s) => ({
        sessions: page.sessions,
        sessionsTotal: page.total,
        sessionsVersion: s.sessionsVersion + 1,
        loading: { ...s.loading, sessions: false },
      }));
    } catch (err) {
      set((s) => ({
        loading: { ...s.loading, sessions: false },
        error: err instanceof Error ? err.message : "Failed to load sessions",
      }));
    }
  },

  fetchStats: async () => {
    if (get().loading.stats) return;
    set((s) => ({ loading: { ...s.loading, stats: true } }));
    try {
      const stats = await client.fetchStats();
      set((s) => ({ stats, loading: { ...s.loading, stats: false } }));
    } catch (err) {
      set((s) => ({
        loading: { ...s.loading, stats: false },
        error: err instanceof Error ? err.message : "Failed to load stats",
      }));
    }
  },

  fetchDetail: async (id: string) => {
    if (get().detailId === id && get().detail !== null) return;
    set((s) => ({ loading: { ...s.loading, detail: true }, detail: null, detailId: id }));
    try {
      const detail = await client.fetchSessionDetail(id);
      set((s) => ({ detail, loading: { ...s.loading, detail: false } }));
    } catch (err) {
      set((s) => ({
        loading: { ...s.loading, detail: false },
        detailId: null,
        error: err instanceof Error ? err.message : "Failed to load session",
      }));
    }
  },

  clearDetail: () => set({ detail: null, detailId: null }),
}));
