import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "../db/database";
import { handleApi } from "./api";

// Real databases on disk: as slow as the other database tests on windows-latest.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function call(pathname: string, opts: { demo?: boolean } = {}) {
  const repo = mkdtempSync(join(tmpdir(), "skry-api-"));
  dirs.push(repo);
  openDatabase(repo).close();
  const out = { status: 0, headers: {} as Record<string, unknown>, body: "" };
  const res = {
    writeHead(status: number, headers: Record<string, unknown>) {
      out.status = status;
      out.headers = headers;
    },
    end(body: string) {
      out.body = body;
    },
  };
  const handled = handleApi(pathname, repo, res as never, opts);
  return { handled, ...out };
}

describe("handleApi", () => {
  for (const demo of [false, true]) {
    it(`answers unknown /api/ paths with a JSON 404, never the app's HTML${demo ? " (demo)" : ""}`, () => {
      for (const p of ["/api/nope", "/api/sessions/x/extra", "/api/", "/api"]) {
        const r = call(p, { demo });
        expect(r.handled, p).toBe(true);
        expect(r.status, p).toBe(404);
        expect(r.headers["Content-Type"]).toBe("application/json");
        expect(JSON.parse(r.body)).toEqual({ error: "Not found" });
      }
    });

    it(`leaves paths outside /api/ to the static server${demo ? " (demo)" : ""}`, () => {
      for (const p of ["/", "/sessions/abc", "/apiary", "/assets/app.js"]) expect(call(p, { demo }).handled, p).toBe(false);
    });
  }

  it("still serves known routes", () => {
    expect(call("/api/meta").status).toBe(200);
    expect(call("/api/stats").status).toBe(200);
  });
});
