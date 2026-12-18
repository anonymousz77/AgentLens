// Working-tree snapshot (takeSnapshot) on generated repositories of several
// sizes. A hook takes one snapshot per session boundary, so this is the part
// of the hook budget (DESIGN §9: hook p95 ≤ 250 ms) that grows with the
// repository. Each run edits one tracked file and adds one untracked file, as
// an agent's turn does, then snapshots. Seeded (from the user's index, the
// shipped path) and unseeded (empty index, every file hashed) are both timed.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { takeSnapshot } from "../src/git/snapshot";
import { summarize, tmpDir, writeResult, type Summary } from "./lib/harness";

const SIZES = (process.env["SKRY_BENCH_SNAPSHOT_SIZES"] ?? "1000,10000,50000").split(",").map(Number);
const RUNS = Number(process.env["SKRY_BENCH_SNAPSHOT_RUNS"] ?? 50);
const UNSEEDED_RUNS = Number(process.env["SKRY_BENCH_SNAPSHOT_UNSEEDED_RUNS"] ?? 10);
const WARMUP = 3;
const BUDGET_MS = 250;
const FILES_PER_DIR = 100;

function git(cwd: string, args: string[], input?: string): string {
  return execFileSync("git", args, { cwd, input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], maxBuffer: 1 << 28, windowsHide: true });
}

/** One commit of `files` small source files in directories of 100, written with one fast-import stream. */
function makeRepo(files: number): string {
  const root = tmpDir(`skry-bench-snapshot-${files}-`);
  git(root, ["init", "-q", "-b", "main"]);
  git(root, ["config", "core.autocrlf", "false"]);
  const blob = (s: string) => `data ${Buffer.byteLength(s)}\n${s}\n`;
  const parts: string[] = ["commit refs/heads/main\ncommitter bench <bench@example.invalid> 1700000000 +0000\n", blob("base")];
  for (let i = 0; i < files; i++) {
    const rel = `src/d${Math.floor(i / FILES_PER_DIR)}/f${i % FILES_PER_DIR}.ts`;
    parts.push(`M 100644 inline ${rel}\n`, blob(`export const v${i} = ${i};\n`));
  }
  git(root, ["fast-import", "--quiet"], parts.join(""));
  git(root, ["checkout", "-q", "-f", "main"]);
  return root;
}

/** Makes the user's index current, as it is after any `git status`; files older than the index are clean. */
function settle(root: string): void {
  const index = path.join(root, ".git", "index");
  const past = new Date(Date.now() - 10_000);
  git(root, ["ls-files", "-z"])
    .split("\0")
    .filter(Boolean)
    .forEach((rel) => fs.utimesSync(path.join(root, rel), past, past));
  git(root, ["update-index", "-q", "--really-refresh"]);
  fs.utimesSync(index, new Date(), new Date());
}

function time(root: string, n: number, seed: boolean): number[] {
  const samples: number[] = [];
  for (let i = -WARMUP; i < n; i++) {
    // What an agent's turn leaves: one edited file and one new file.
    fs.writeFileSync(path.join(root, "src", "d0", "f0.ts"), `export const v0 = ${i};\n`);
    fs.writeFileSync(path.join(root, `untracked-${i + WARMUP}.ts`), `export const u = ${i};\n`);
    const t0 = performance.now();
    takeSnapshot(root, { seed });
    const ms = performance.now() - t0;
    if (i >= 0) samples.push(ms);
  }
  return samples;
}

const fmt = (s: Summary) => `p50 ${s.p50.toFixed(0)} ms, p95 ${s.p95.toFixed(0)} ms, max ${s.max.toFixed(0)} ms`;

interface SizeResult {
  files: number;
  generateMs: number;
  seeded: Summary;
  unseeded: Summary;
  withinHookBudget: boolean;
}
const results: SizeResult[] = [];
const samples: Record<string, number[]> = {};
for (const files of SIZES) {
  const g0 = performance.now();
  const root = makeRepo(files);
  settle(root);
  const generateMs = performance.now() - g0;
  const seeded = time(root, RUNS, true);
  const unseeded = time(root, UNSEEDED_RUNS, false);
  samples[`seeded-${files}`] = seeded;
  samples[`unseeded-${files}`] = unseeded;
  const r: SizeResult = {
    files,
    generateMs,
    seeded: summarize(seeded),
    unseeded: summarize(unseeded),
    withinHookBudget: summarize(seeded).p95 <= BUDGET_MS,
  };
  results.push(r);
  console.log(
    `snapshot: ${files} files — seeded ${fmt(r.seeded)}; unseeded ${fmt(r.unseeded)}` +
      ` — p95 ${r.withinHookBudget ? "within" : "OVER"} ${BUDGET_MS} ms (repository generated in ${(generateMs / 1000).toFixed(1)} s)`
  );
  fs.rmSync(root, { recursive: true, force: true });
}

const file = writeResult({
  bench: "snapshot",
  budget: `seeded snapshot p95 <= ${BUDGET_MS} ms (the whole hook's budget; the hook adds Node start-up and one transaction)`,
  met: results.every((r) => r.withinHookBudget),
  summary: { runs: RUNS, unseededRuns: UNSEEDED_RUNS, warmup: WARMUP, change: "one edited tracked file + one new untracked file per run", sizes: results },
  samples,
});
console.log(`  -> ${file}`);
