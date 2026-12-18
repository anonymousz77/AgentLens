/**
 * The dashboard is a browser build and type-checks without Node's types, so
 * every module it reaches in `src/` (demo data, API types, pricing) must be
 * free of Node imports and globals, including through `import type`, which
 * still makes tsc load the file. This walks the dashboard's relative imports.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "..");
const DASHBOARD = path.join(ROOT, "dashboard", "src");
const SRC = path.join(ROOT, "src");
const IMPORT = /(?:import|export)\s+(?:type\s+)?(?:[^"';]*?\s+from\s+)?["']([^"']+)["']/g;
const NODE_ONLY = /["']node:|\bprocess\.|\bNodeJS\.|\bBuffer\b|\brequire\(/;

function resolve(from: string, spec: string): string | null {
  if (!spec.startsWith(".")) return null;
  const base = path.resolve(path.dirname(from), spec);
  for (const c of [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")]) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  return null;
}

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) out.push(p);
  }
  return out;
}

describe("dashboard imports", () => {
  it("reach only Node-free modules of src/", () => {
    const seen = new Set<string>();
    const queue = walk(DASHBOARD);
    const reached: string[] = [];
    while (queue.length > 0) {
      const file = queue.pop()!;
      if (seen.has(file)) continue;
      seen.add(file);
      if (file.startsWith(SRC + path.sep)) reached.push(file);
      const text = fs.readFileSync(file, "utf8");
      for (const m of text.matchAll(IMPORT)) {
        const next = resolve(file, m[1]!);
        if (next !== null) queue.push(next);
      }
    }
    expect(reached.length).toBeGreaterThan(0);
    const offenders = reached.filter((f) => NODE_ONLY.test(fs.readFileSync(f, "utf8"))).map((f) => path.relative(ROOT, f));
    expect(offenders).toEqual([]);
  });
});
