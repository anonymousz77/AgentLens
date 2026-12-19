// Serves the assembled deployment (dashboard/deploy) the way Vercel does with
// dashboard/vercel.json: files first, then the config's rewrites, otherwise
// 404.html, with the config's response headers (Content-Security-Policy and the
// rest) applied, so the end-to-end tests run under the real policy.
// Used by the end-to-end tests; not part of the deployment.
//
//   node e2e/serve.mjs <dir> <port> [vercel.json]
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(process.argv[2] ?? path.join(here, "../../dashboard/deploy"));
const port = Number(process.argv[3] ?? 4329);
const configPath = path.resolve(process.argv[4] ?? path.join(here, "../../dashboard/vercel.json"));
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

/**
 * A Vercel `source` pattern (path-to-regexp syntax) as a RegExp. Supports the
 * forms a config here uses: literal paths, `(regex)` groups and `:name`,
 * `:name*`, `:name+` parameters. Anything else throws, so an unsupported
 * pattern fails the test run instead of silently matching nothing.
 */
function sourceToRegExp(source) {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const c = source[i];
    if (c === "(") {
      let depth = 0;
      let j = i;
      for (; j < source.length; j++) {
        if (source[j] === "\\") {
          j++;
          continue;
        }
        if (source[j] === "(") depth++;
        else if (source[j] === ")" && --depth === 0) break;
      }
      if (depth !== 0) throw new Error(`unbalanced group in source ${source}`);
      out += source.slice(i, j + 1);
      i = j + 1;
    } else if (c === "/" && source[i + 1] === ":") {
      const m = /^:([A-Za-z_]\w*)([*+]?)/.exec(source.slice(i + 1));
      if (!m) throw new Error(`bad parameter in source ${source}`);
      const segments = "[^/]+(?:/[^/]+)*";
      out += m[2] === "*" ? `(?:/${segments})?` : m[2] === "+" ? `/${segments}` : "/[^/]+";
      i += 1 + m[0].length;
    } else if (/[A-Za-z0-9/_.\-]/.test(c)) {
      out += c === "." ? "\\." : c;
      i++;
    } else {
      throw new Error(`unsupported character ${JSON.stringify(c)} in source ${source}`);
    }
  }
  return new RegExp(`^${out}/?$`);
}

const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
const headerRules = (config.headers ?? []).map((r) => ({ match: sourceToRegExp(r.source), headers: r.headers }));
const rewrites = (config.rewrites ?? []).map((r) => {
  if (/[:(]/.test(r.destination)) throw new Error(`serve: rewrite destinations with parameters are not supported (${r.destination})`);
  return { match: sourceToRegExp(r.source), destination: r.destination };
});

/** Every header rule whose source matches, in order; a later rule wins for the same header. */
function headersFor(urlPath) {
  const out = {};
  for (const rule of headerRules) {
    if (!rule.match.test(urlPath)) continue;
    for (const { key, value } of rule.headers) out[key.toLowerCase()] = value;
  }
  return out;
}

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
    if (!file) {
      const rewrite = rewrites.find((r) => r.match.test(urlPath));
      if (rewrite) file = resolve(rewrite.destination);
    }
    if (!file) {
      file = path.join(root, "404.html");
      status = 404;
    }
    res.writeHead(status, {
      ...headersFor(urlPath),
      "content-type": TYPES[path.extname(file)] ?? "application/octet-stream",
    });
    fs.createReadStream(file).pipe(res);
  })
  .listen(port, "127.0.0.1", () => console.log(`serving ${root} on http://127.0.0.1:${port} with headers from ${configPath}`));
