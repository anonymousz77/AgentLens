import type http from "http";
import { getSessionPage, getSessionDetail, getStats } from "../api/read";
import { pageSessions, parseSessionPageQuery } from "../api/paging";
import { getDemoSessions, getDemoSession, getDemoStats } from "./demo";

function sendJson(res: http.ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-cache",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

/**
 * Handles /api/* routes. Returns true if it answered: every /api/ path is
 * answered here (unknown ones with a JSON 404), anything else is left to the
 * static server.
 * When opts.demo is true, all session/stats endpoints serve in-memory demo data
 * and the real database is never opened.
 */
export function handleApi(
  pathname: string,
  repoRoot: string,
  res: http.ServerResponse,
  opts: { demo?: boolean; autoDemo?: boolean; query?: URLSearchParams } = {}
): boolean {
  const { demo = false, autoDemo = false } = opts;
  const query = opts.query ?? new URLSearchParams();

  // /api/meta — always served; lets the frontend know whether to show the banner.
  if (pathname === "/api/meta") {
    sendJson(res, 200, { demo, autoDemo });
    return true;
  }

  if (demo) {
    if (pathname === "/api/sessions") {
      sendJson(res, 200, pageSessions(getDemoSessions(), parseSessionPageQuery(query)));
      return true;
    }

    const sessionMatch = /^\/api\/sessions\/([^/]+)$/.exec(pathname);
    if (sessionMatch !== null) {
      const id = sessionMatch[1]!;
      const detail = getDemoSession(id);
      if (detail === null) {
        sendJson(res, 404, { error: "Session not found" });
      } else {
        sendJson(res, 200, detail);
      }
      return true;
    }

    if (pathname === "/api/stats") {
      sendJson(res, 200, getDemoStats());
      return true;
    }

    return notFound(pathname, res);
  }

  // ── Real DB paths ─────────────────────────────────────────────────────────────

  if (pathname === "/api/sessions") {
    sendJson(res, 200, getSessionPage(repoRoot, parseSessionPageQuery(query)));
    return true;
  }

  const sessionMatch = /^\/api\/sessions\/([^/]+)$/.exec(pathname);
  if (sessionMatch !== null) {
    const id = sessionMatch[1]!;
    const detail = getSessionDetail(repoRoot, id);
    if (detail === null) {
      sendJson(res, 404, { error: "Session not found" });
    } else {
      sendJson(res, 200, detail);
    }
    return true;
  }

  if (pathname === "/api/stats") {
    const stats = getStats(repoRoot);
    sendJson(res, 200, stats);
    return true;
  }

  return notFound(pathname, res);
}

/**
 * An unknown /api/ path is a JSON 404: the app's HTML (the static server's
 * fallback for client-side routes) would read as a successful API response.
 */
function notFound(pathname: string, res: http.ServerResponse): boolean {
  if (pathname !== "/api" && !pathname.startsWith("/api/")) return false;
  sendJson(res, 404, { error: "Not found" });
  return true;
}
