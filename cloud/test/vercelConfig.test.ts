/**
 * cloud/vercel.json: the dashboard document gets the Content-Security-Policy.
 * `/app/(.*)` matched the assets under /app/ but not /app itself, so the HTML
 * page, the one place a CSP takes effect, was served without it.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const config = JSON.parse(fs.readFileSync(path.join(here, "..", "vercel.json"), "utf8")) as {
  rewrites: Array<{ source: string; destination: string }>;
  headers: Array<{ source: string; headers: Array<{ key: string; value: string }> }>;
};

describe("vercel.json", () => {
  it("sends the CSP on every path that serves the dashboard document, /app included", () => {
    const documentRoutes = config.rewrites.filter((r) => r.destination === "/app/index.html").map((r) => r.source);
    const cspRoutes = config.headers
      .filter((h) => h.headers.some((x) => x.key === "Content-Security-Policy"))
      .map((h) => h.source);
    expect(documentRoutes).toEqual(["/app/:path*"]);
    // `:path*` matches zero or more segments, so /app and /app/anything.
    for (const route of documentRoutes) expect(cspRoutes).toContain(route);
  });

  it("keeps the CSP strict: no inline or remote scripts, no framing", () => {
    const csp = config.headers.flatMap((h) => h.headers).find((x) => x.key === "Content-Security-Policy")!.value;
    expect(csp).toContain("script-src 'self';");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-(inline|eval)'/);
  });
});
