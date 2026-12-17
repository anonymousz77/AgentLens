// The hosted demo (VITE_DEMO=1, see api/client.ts) runs the CLI's own demo
// generator in the browser, so `skry dashboard --demo` and the hosted demo
// show the same 36 sessions, scored by the real scoring engine. It never
// touches a backend or database.

import {
  getDemoSessions as cliDemoSessions,
  getDemoSession as cliDemoSession,
  getDemoStats as cliDemoStats,
} from "../../../src/server/demo";
import type { SessionSummary, SessionDetail, AgentStats } from "./types";

export function getDemoSessions(): SessionSummary[] {
  return cliDemoSessions();
}

export function getDemoSession(id: string): SessionDetail | null {
  return cliDemoSession(id);
}

export function getDemoStats(): AgentStats {
  return cliDemoStats();
}
