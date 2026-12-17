// Serves the assembled deployment (dashboard/deploy) the way dashboard/vercel.json
// routes it: files first, then /app/* -> /app/index.html, otherwise 404.html.
// Used by the end-to-end tests; not part of the deployment.
//
//   node e2e/serve.mjs <dir> <port>
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

const root = path.resolve(process.argv[2] ?? "../dashboard/deploy");
const port = Number(process.argv[3] ?? 4329);
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".xml": "application/xml",
  ".txt": "text/plain; charset=utf-8",
  ".json": "application/json",
};

if (!fs.existsSync(path.join(root, "index.html"))) {
  console.error(`serve: no build at ${root}; run "npm run build:deploy" in dashboard/ first`);
  process.exit(1);
}

/** The file a path resolves to, or null; never a file outside the root. */
function resolve(urlPath) {
  const target = path.resolve(root, `.${urlPath}`);
  if (target !== root && !target.startsWith(root + path.sep)) return null;
  try {
    const stat = fs.statSync(target);
    if (stat.isFile()) return target;
    if (stat.isDirectory() && fs.existsSync(path.join(target, "index.html"))) return path.join(target, "index.html");
  } catch {
    // Not on disk: fall through to the rewrites.
  }
  return null;
}

http
  .createServer((req, res) => {
    let urlPath;
    try {
      urlPath = decodeURIComponent(new URL(req.url ?? "/", "http://localhost").pathname);
    } catch {
      res.writeHead(400).end();
      return;
    }
    let file = resolve(urlPath);
    let status = 200;
    if (!file && (urlPath === "/app" || urlPath.startsWith("/app/"))) file = path.join(root, "app", "index.html");
    if (!file) {
      file = path.join(root, "404.html");
      status = 404;
    }
    res.writeHead(status, { "content-type": TYPES[path.extname(file)] ?? "application/octet-stream" });
    fs.createReadStream(file).pipe(res);
  })
  .listen(port, "127.0.0.1", () => console.log(`serving ${root} on http://127.0.0.1:${port}`));
