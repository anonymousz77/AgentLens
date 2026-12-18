// Bisection over a generated 1,000-commit repository, end to end: real git
// worktrees, Skry's check pipeline (runChecksAt) and a real vitest run per probe.
// Budget (DESIGN §9): ≤ 11 probes; wall time is reported, not budgeted.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { executeBisect } from "../src/bisect/run";
import type { Check } from "../src/types";
import { BENCH_ROOT, summarize, tmpDir, writeResult } from "./lib/harness";

const COMMITS = Number(process.env["SKRY_BENCH_COMMITS"] ?? 1000);
// Positions (1-based among the commits after the base) where the regression lands.
const POSITIONS = (process.env["SKRY_BENCH_POSITIONS"] ?? "1,250,500,777,1000").split(",").map(Number);
const SKRY_NODE_MODULES = path.resolve(BENCH_ROOT, "..", "node_modules");

process.env["SKRY_NO_CACHE"] = "1"; // measure real probes, never cached results

function git(cwd: string, args: string[], input?: string): string {
  return execFileSync("git", args, { cwd, input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], maxBuffer: 1 << 28, windowsHide: true });
}

/**
 * Builds the repository with one `git fast-import` stream: a base commit plus
 * COMMITS commits, each touching `log.txt`; `status.txt` turns to "bad" at
 * commit `culprit` and a vitest test asserts it is "ok".
 */
function makeRepo(culprit: number): { root: string; base: string; final: string; expected: string } {
  const root = tmpDir(`skry-bench-bisect-${culprit}-`);
  git(root, ["init", "-q", "-b", "main"]);
  git(root, ["config", "user.email", "bench@example.invalid"]);
  git(root, ["config", "user.name", "bench"]);
  git(root, ["config", "core.autocrlf", "false"]);
  const files: Record<string, string> = {
    "package.json": JSON.stringify({ name: "bisect-bench", private: true, type: "module", devDependencies: { vitest: "*" } }, null, 2) + "\n",
    ".gitignore": "node_modules\n.skry/\n",
    "status.test.js":
      'import { readFileSync } from "node:fs";\nimport { test, expect } from "vitest";\n' +
      'test("status is ok", () => {\n  expect(readFileSync(new URL("./status.txt", import.meta.url), "utf8").trim()).toBe("ok");\n});\n',
  };
  const blob = (s: string) => `data ${Buffer.byteLength(s)}\n${s}\n`;
  let stream = "";
  let log = "";
  for (let i = 0; i <= COMMITS; i++) {
    log += `commit ${i}\n`;
    const status = i >= culprit ? "bad\n" : "ok\n";
    stream += `commit refs/heads/main\nmark :${i + 1}\ncommitter bench <bench@example.invalid> ${1_700_000_000 + i * 60} +0000\n`;
    stream += blob(i === 0 ? "base" : `change ${i}`);
    if (i > 0) stream += `from :${i}\n`;
    if (i === 0) for (const [f, c] of Object.entries(files)) stream += `M 100644 inline ${f}\n${blob(c)}`;
    stream += `M 100644 inline log.txt\n${blob(log)}`;
    if (i === 0 || i === culprit) stream += `M 100644 inline status.txt\n${blob(status)}`;
  }
  git(root, ["fast-import", "--quiet"], stream);
  git(root, ["checkout", "-q", "main"]);
  // The project's dependencies, installed once (untracked, like a real checkout).
  fs.symlinkSync(SKRY_NODE_MODULES, path.join(root, "node_modules"), "junction");
  const shas = git(root, ["rev-list", "--reverse", "main"]).trim().split("\n");
  if (shas.length !== COMMITS + 1) throw new Error(`expected ${COMMITS + 1} commits, got ${shas.length}`);
  return { root, base: shas[0]!, final: shas[COMMITS]!, expected: shas[culprit]! };
}

function check(phase: "baseline" | "final", failed: number): Check {
  return { id: phase, session_id: "bench", kind: "test", phase, passed: 1 - failed, failed, total: 1, coverage_pct: null, runtime_ms: 0, raw_output: "" };
}

interface Run { culprit: number; correct: boolean; probes: number; wallMs: number; msPerProbe: number; generateMs: number }
const runs: Run[] = [];
for (const culprit of POSITIONS) {
  const g0 = performance.now();
  const repo = makeRepo(culprit);
  const generateMs = performance.now() - g0;
  const log = console.log;
  console.log = () => {}; // executeBisect prints progress; keep the bench output readable
  const t0 = performance.now();
  let result;
  try {
    result = await executeBisect(repo.root, repo.base, repo.final, [check("baseline", 0)], [check("final", 1)], { retries: 1, json: false });
  } finally {
    console.log = log;
  }
  const wallMs = performance.now() - t0;
  const probes = result?.checks_run ?? -1;
  const correct = result?.culprit?.sha === repo.expected;
  runs.push({ culprit, correct, probes, wallMs, msPerProbe: probes > 0 ? wallMs / probes : Number.NaN, generateMs });
  console.log(`bisect: regression at commit ${culprit}/${COMMITS}: ${correct ? "found" : "WRONG"} in ${probes} probes, ${(wallMs / 1000).toFixed(1)} s (${(wallMs / probes / 1000).toFixed(2)} s/probe; repo generated in ${(generateMs / 1000).toFixed(1)} s)`);
  fs.rmSync(repo.root, { recursive: true, force: true });
}

const maxProbes = Math.max(...runs.map((r) => r.probes));
const met = runs.every((r) => r.correct) && maxProbes <= 11;
const wall = summarize(runs.map((r) => r.wallMs));
console.log(`bisect: max ${maxProbes} probes over ${runs.length} positions (budget ≤ 11, all culprits correct: ${runs.every((r) => r.correct)}) — ${met ? "met" : "NOT met"}; wall p50 ${(wall.p50 / 1000).toFixed(1)} s`);
const file = writeResult({
  bench: "bisect",
  budget: "<= 11 probes on a 1,000-commit range; correct culprit; wall time reported",
  met,
  summary: { commits: COMMITS, probe: "detached git worktree + Skry runChecksAt + vitest run (one test), cache disabled", runs, maxProbes, wallMs: wall },
});
console.log(`  -> ${file}`);
