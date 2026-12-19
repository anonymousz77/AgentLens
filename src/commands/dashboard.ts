import http from "http";
import { execFile } from "node:child_process";
import pc from "picocolors";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isInitialized, openDatabase } from "../db/database";
import { getSessionCount } from "../api/read";
import { handleApi } from "../server/api";
import { serveStatic } from "../server/static";

const DEFAULT_PORT = 4319;

/** Only loopback Host headers (with the server's port) are served. */
export function isAllowedHost(host: string | undefined, port: number): boolean {
  if (host === undefined) return false;
  return [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`].includes(host.toLowerCase());
}

/**
 * Locates the built dashboard assets. In the published package the CLI bundle
 * lives in dist/cli/ next to dist/dashboard/; when running from source (tsx)
 * the module lives in src/commands/ and the build output is ../../dist/dashboard.
 */
export function resolveDashboardRoot(
  moduleUrl: string = import.meta.url,
  exists: (p: string) => boolean = fs.existsSync
): string {
  const candidates = [fileURLToPath(new URL("../dashboard/", moduleUrl))];
  // Only a module running from the source tree (src/commands/*.ts via tsx)
  // may look outside its own directory; an installed bundle never does.
  if (/\/src\/commands\/[^/]+\.ts$/.test(new URL(moduleUrl).pathname)) {
    candidates.push(fileURLToPath(new URL("../../dist/dashboard/", moduleUrl)));
  }
  return candidates.find((c) => exists(path.join(c, "index.html"))) ?? candidates[0]!;
}

/** The program and argv that open a URL in the default browser: no shell. */
export function browserCommand(url: string, platform: NodeJS.Platform = process.platform): [string, string[]] {
  if (platform === "win32") return ["rundll32.exe", ["url.dll,FileProtocolHandler", url]];
  if (platform === "darwin") return ["open", [url]];
  return ["xdg-open", [url]];
}

function openBrowser(url: string): void {
  const [cmd, args] = browserCommand(url);
  // Errors are ignored: the URL is already printed.
  execFile(cmd, args, { windowsHide: true }, () => {});
}

export function runDashboard(
  repoRoot: string,
  opts: { port?: number; demo?: boolean }
): void {
  const explicitDemo = opts.demo ?? false;

  if (!explicitDemo && !isInitialized(repoRoot)) {
    console.error(pc.red("Error: Skry is not initialised in this directory."));
    console.error(pc.dim("Run `skry init` first."));
    process.exit(1);
  }

  // Determine effective demo mode.
  // Auto-demo kicks in when the DB is empty so first-run users see a live scene.
  let autoDemo = false;
  if (!explicitDemo && isInitialized(repoRoot)) {
    // The API reads the database read-only: bring it to the current schema first.
    openDatabase(repoRoot).close();
    autoDemo = getSessionCount(repoRoot) === 0;
  }

  const effectiveDemo = explicitDemo || autoDemo;

  if (explicitDemo) {
    console.log(
      pc.yellow(
        "\n  ⚠  Running in DEMO mode — showing synthetic data (your real database is untouched).\n"
      )
    );
  }

  const port = opts.port ?? DEFAULT_PORT;

  const staticRoot = resolveDashboardRoot();

  const server = http.createServer((req, res) => {
    // DNS-rebinding guard: a page on another origin that resolves its own
    // hostname to 127.0.0.1 still sends its own Host header.
    if (!isAllowedHost(req.headers.host, port)) {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("Forbidden: unexpected Host header");
      return;
    }
    const url = new URL(req.url ?? "/", `http://localhost:${port}`);
    const pathname = url.pathname;

    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { Allow: "GET, HEAD" });
      res.end("Method Not Allowed");
      return;
    }

    try {
      const handled = handleApi(pathname, repoRoot, res, {
        demo: effectiveDemo,
        autoDemo,
        query: url.searchParams,
      });
      if (!handled) {
        serveStatic(staticRoot, req, res);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(pc.red("Request error:"), msg);
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Internal server error" }));
      }
    }
  });

  server.listen(port, "127.0.0.1", () => {
    const url = `http://localhost:${port}`;
    console.log(
      `\n  ${pc.bold("Skry Dashboard")}  ${pc.dim("→")}  ${pc.cyan(url)}\n`
    );
    console.log(pc.dim("  Press Ctrl+C to stop.\n"));
    openBrowser(url);
  });

  server.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EADDRINUSE") {
      console.error(
        pc.red(`\n  Port ${port} is already in use. Try: skry dashboard --port <number>\n`)
      );
    } else {
      console.error(pc.red("Server error:"), err.message);
    }
    process.exit(1);
  });
}
