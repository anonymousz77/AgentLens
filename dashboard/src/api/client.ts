import type { AgentStats, SessionDetail } from "./types";
import { getDemoSessions, getDemoSession, getDemoStats } from "./demoData";
import { pageSessions, sessionPageSearch, type SessionPage, type SessionPageQuery } from "./paging";
import { fetchCloudSessionDetail, fetchCloudSessionPage, fetchCloudStats } from "./cloud";

// One dashboard, three data sources, chosen at build time (Vite replaces these
// flags statically, so the branches a build does not use are dropped):
// - demo  (VITE_DEMO=1, the public site's /app): the client-side synthetic generator, no backend;
// - cloud (VITE_DATA_SOURCE=cloud, a Skry Cloud deployment): the org read API;
// - local (default, `skry dashboard`): the CLI's own server.
const DEMO = import.meta.env.VITE_DEMO === "1";
const CLOUD = import.meta.env.VITE_DATA_SOURCE === "cloud";

async function get<T>(path: string): Promise<T> {
  const res = await fetch(path);
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`GET ${path} → ${res.status}: ${body}`);
  }
  return res.json() as Promise<T>;
}

/** One page of sessions, sorted and filtered by the server (or the demo data). */
export const fetchSessionPage = (query: SessionPageQuery): Promise<SessionPage> =>
  DEMO
    ? Promise.resolve(pageSessions(getDemoSessions(), query))
    : CLOUD
      ? fetchCloudSessionPage(query)
      : get<SessionPage>(`/api/sessions?${sessionPageSearch(query)}`);

export const fetchStats = (): Promise<AgentStats> =>
  DEMO ? Promise.resolve(getDemoStats()) : CLOUD ? fetchCloudStats() : get<AgentStats>("/api/stats");

export const fetchSessionDetail = (id: string): Promise<SessionDetail> =>
  DEMO
    ? Promise.resolve(getDemoSession(id)).then((d) => {
        if (d === null) throw new Error(`GET /api/sessions/${id} → 404`);
        return d;
      })
    : CLOUD
      ? fetchCloudSessionDetail(id)
      : get<SessionDetail>(`/api/sessions/${encodeURIComponent(id)}`);

export const fetchMeta = (): Promise<{ demo: boolean; autoDemo: boolean }> =>
  DEMO
    ? Promise.resolve({ demo: true, autoDemo: true })
    : get<{ demo: boolean; autoDemo: boolean }>("/api/meta");
