import fs from "node:fs";
import path from "node:path";
import type http from "node:http";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".map": "application/json",
};

const NUL = String.fromCharCode(0);

/**
 * Maps a request URL to a file under `staticRoot`, or null when the request
 * escapes the root. The path is percent-decoded first (so `%2e%2e%2f` cannot
 * slip past) and containment uses `path.relative`, not a string prefix (so a
 * sibling such as `dashboard-evil/` is not mistaken for `dashboard/`).
 */
export function resolveStaticPath(staticRoot: string, rawUrl: string): string | null {
  const urlPath = rawUrl.split("?")[0] ?? "/";
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null; // malformed escape sequence
  }
  // No legitimate asset URL contains a backslash; rejecting it keeps the
  // containment check identical on POSIX (where it is a filename character)
  // and Windows (where it is a separator).
  if (decoded.includes(NUL) || decoded.includes(String.fromCharCode(92))) return null;
  const root = path.resolve(staticRoot);
  const relative = decoded === "/" ? "index.html" : decoded.replace(/^[/\\]+/, "");
  const resolved = path.resolve(root, relative);
  const rel = path.relative(root, resolved);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  return resolved;
}

export function serveStatic(staticRoot: string, req: http.IncomingMessage, res: http.ServerResponse): void {
  const resolved = resolveStaticPath(staticRoot, req.url ?? "/");
  if (resolved === null) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  let filePath = resolved;
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    // SPA fallback — any unknown path serves index.html
    filePath = path.join(staticRoot, "index.html");
  }

  if (!fs.existsSync(filePath)) {
    res.writeHead(404);
    res.end("Dashboard not built. Run `npm run build` first.");
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME[ext] ?? "application/octet-stream";

  try {
    const content = fs.readFileSync(filePath);
    res.writeHead(200, {
      "Content-Type": contentType,
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    });
    res.end(content);
  } catch {
    res.writeHead(500);
    res.end("Internal Server Error");
  }
}
