/**
 * A local Skry Cloud: the real API handlers and SQL (migrations applied to an
 * in-process Postgres, PGlite) behind a node:http server, plus the org
 * dashboard build from public/app. Supabase's gateway is stood in for by the
 * same PostgREST fake the tests use. For trying `skry push`, the dashboard
 * and the k6 script locally; nothing here is used in production.
 *
 *   npm run dev            # http://localhost:8787
 *   PORT=9000 npm run dev
 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { health, ingest, orgs, session, sessions, stats, type Deps } from "../src/handlers.js";
import { SupabaseStore } from "../src/store.js";
import { createTestDb, serviceRpc } from "../test/db.js";
import { createFakePostgrest, PUBLISHABLE_KEY, SECRET_KEY, TEST_URL } from "../test/postgrest.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(here, "..", "public");
const port = Number(process.env["PORT"] ?? 8787);
const quiet = process.env["SKRY_DEV_QUIET"] === "1";

const routes: Record<string, (r: Request, d: Deps) => Promise<Response>> = {
  "/api/v1/ingest": ingest,
  "/api/v1/health": health,
  "/api/v1/orgs": orgs,
  "/api/v1/sessions": sessions,
  "/api/v1/session": session,
  "/api/v1/stats": stats,
};

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".json": "application/json",
};

function serveStatic(pathname: string, res: http.ServerResponse): void {
  if (pathname === "/") {
    res.writeHead(302, { Location: "/app" });
    res.end();
    return;
  }
  const rel = decodeURIComponent(pathname).replace(/^\/+/, "");
  let file = path.resolve(publicDir, rel);
  const inside = path.relative(publicDir, file);
  if (inside.startsWith("..") || path.isAbsolute(inside) || rel.includes("\0")) {
    res.writeHead(400).end();
    return;
  }
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    // The dashboard is a single-page app under /app.
    file = path.join(publicDir, "app", "index.html");
    if (!pathname.startsWith("/app") || !fs.existsSync(file)) {
      res.writeHead(404, { "Content-Type": "text/plain" }).end("not found (run npm run build for the dashboard)");
      return;
    }
  }
  res.writeHead(200, { "Content-Type": MIME[path.extname(file)] ?? "application/octet-stream" });
  fs.createReadStream(file).pipe(res);
}

async function main(): Promise<void> {
  const db = await createTestDb();
  await serviceRpc(db, "select public.admin_create_org('demo', 'Demo org (synthetic data)', 3650, true) as r");
  await serviceRpc(db, "select public.admin_create_org('load', 'Load test', 7, false) as r");
  const demoKey = await serviceRpc<{ key: string }>(db, "select public.create_api_key('demo', 'seed') as r");
  // The load-test key allows the k6 profile's 10 req/s with headroom.
  const loadKey = await serviceRpc<{ key: string }>(db, "select public.create_api_key('load', 'k6', 600, 50) as r");

  const fake = createFakePostgrest(db);
  const store = new SupabaseStore({ url: TEST_URL, secretKey: SECRET_KEY, publishableKey: PUBLISHABLE_KEY, fetch: fake.fetch });
  const deps: Deps = {
    store,
    log: quiet ? undefined : (e) => console.log(JSON.stringify(e)),
    captureException: (err) => console.error(err),
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const handler = routes[url.pathname];
    if (!handler) return serveStatic(url.pathname, res);
    const body = req.method === "GET" || req.method === "HEAD" ? null : (Readable.toWeb(req) as ReadableStream<Uint8Array>);
    const request = new Request(url, {
      method: req.method ?? "GET",
      headers: Object.entries(req.headers).flatMap(([k, v]) =>
        v === undefined ? [] : Array.isArray(v) ? v.map((x) => [k, x] as [string, string]) : [[k, v] as [string, string]]
      ),
      body,
      duplex: "half",
    } as RequestInit);
    handler(request, deps)
      .then(async (response) => {
        res.writeHead(response.status, Object.fromEntries(response.headers));
        res.end(Buffer.from(await response.arrayBuffer()));
      })
      .catch((err: unknown) => {
        console.error(err);
        res.writeHead(500).end();
      });
  });

  server.listen(port, "127.0.0.1", () => {
    console.log(`Skry Cloud (local) on http://localhost:${port}`);
    console.log(`  demo org key (seed with npm run seed:demo): ${demoKey.key}`);
    console.log(`  load org key (k6):                          ${loadKey.key}`);
  });
  const stop = () => server.close(() => process.exit(0));
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

void main();
