// Wall time of `skry hook` as an agent runs it (DESIGN §9: hook p95 ≤ 250 ms):
// a new Node process of the built CLI, JSON on stdin, exit. Three events are
// timed on a generated repository: one that is only recorded (PostToolUse),
// and the two that write a snapshot and a session row (SessionStart,
// SessionEnd). The detached worker each boundary starts runs while the next
// hook is timed, as it does in use. Requires `npm run build:cli` first.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { openDatabase } from "../src/db/database";
import { summarize, tmpDir, writeResult, type Summary } from "./lib/harness";

const FILES = Number(process.env["SKRY_BENCH_HOOK_FILES"] ?? 1000);
const RUNS = Number(process.env["SKRY_BENCH_HOOK_RUNS"] ?? 50);
const WARMUP = 3;
const BUDGET_MS = 250;
const CLI = path.resolve(import.meta.dirname, "..", "dist", "cli", "index.js");

if (!fs.existsSync(CLI)) {
  console.error("hook bench: build the CLI first (npm run build:cli)");
  process.exit(1);
}

function git(cwd: string, args: string[], input?: string): string {
  return execFileSync("git", args, { cwd, input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], maxBuffer: 1 << 28, windowsHide: true });
}

function makeRepo(files: number): string {
  const root = tmpDir(`skry-bench-hook-${files}-`);
  git(root, ["init", "-q", "-b", "main"]);
  git(root, ["config", "core.autocrlf", "false"]);
  const blob = (s: string) => `data ${Buffer.byteLength(s)}\n${s}\n`;
  const parts: string[] = ["commit refs/heads/main\ncommitter bench <bench@example.invalid> 1700000000 +0000\n", blob("base")];
  for (let i = 0; i < files; i++) {
    parts.push(`M 100644 inline src/d${Math.floor(i / 100)}/f${i % 100}.ts\n`, blob(`export const v${i} = ${i};\n`));
  }
  parts.push("M 100644 inline .gitignore\n", blob(".skry/\n"));
  git(root, ["fast-import", "--quiet"], parts.join(""));
  git(root, ["checkout", "-q", "-f", "main"]);
  openDatabase(root).close(); // as `skry init` leaves it
  return root;
}

function hook(root: string, event: string, sessionId: string): number {
  const input = JSON.stringify({ session_id: sessionId, cwd: root, hook_event_name: event, source: "startup", reason: "other" });
  const t0 = performance.now();
  const r = spawnSync(process.execPath, [CLI, "hook", "claude-code", event, "--scope", "project"], {
    cwd: root,
    input,
    encoding: "utf8",
    windowsHide: true,
  });
  const ms = performance.now() - t0;
  if (r.status !== 0 || r.stdout !== "") throw new Error(`hook ${event} exited ${r.status} with output`);
  return ms;
}

const root = makeRepo(FILES);
const samples: Record<string, number[]> = { PostToolUse: [], SessionStart: [], SessionEnd: [] };
for (let i = -WARMUP; i < RUNS; i++) {
  const id = `bench-${i + WARMUP}`;
  fs.writeFileSync(path.join(root, "src", "d0", "f0.ts"), `export const v0 = ${i};\n`);
  const start = hook(root, "SessionStart", id);
  const tool = hook(root, "PostToolUse", id);
  fs.writeFileSync(path.join(root, `new-${i + WARMUP}.ts`), `export const n = ${i};\n`);
  const end = hook(root, "SessionEnd", id);
  if (i >= 0) {
    samples["SessionStart"]!.push(start);
    samples["PostToolUse"]!.push(tool);
    samples["SessionEnd"]!.push(end);
  }
}

const fmt = (s: Summary) => `p50 ${s.p50.toFixed(0)} ms, p95 ${s.p95.toFixed(0)} ms, max ${s.max.toFixed(0)} ms`;
const summary = Object.fromEntries(Object.entries(samples).map(([k, v]) => [k, summarize(v)]));
const met = Object.values(summary).every((s) => s.p95 <= BUDGET_MS);
console.log(`hook: ${FILES} files, ${RUNS} runs per event`);
for (const [event, s] of Object.entries(summary)) console.log(`  ${event.padEnd(13)} ${fmt(s)}`);
console.log(`  budget p95 ≤ ${BUDGET_MS} ms on every event: ${met ? "met" : "MISSED"}`);

const file = writeResult({
  bench: FILES === 1000 ? "hook" : `hook-${FILES / 1000}k`,
  budget: `skry hook wall time p95 <= ${BUDGET_MS} ms per event (new process, stdin JSON, exit)`,
  met,
  summary: {
    files: FILES,
    runs: RUNS,
    warmup: WARMUP,
    events: summary,
    note: "the detached worker each boundary starts runs checks concurrently with later hooks, as in use",
  },
  samples,
});
console.log(`  -> ${file}`);

// Let the last worker finish before the repository goes.
// Up to 10 minutes.
for (let i = 0; i < 2400; i++) {
  const db = openDatabase(root);
  const busy = db
    .prepare(
      "SELECT (SELECT COUNT(*) FROM capture_worker) + " +
        "(SELECT COUNT(*) FROM sessions WHERE capture_state = 'pending' OR (capture_state = 'open' AND baseline_at IS NULL)) AS n"
    )
    .get() as { n: number };
  db.close();
  if (busy.n === 0) break;
  await new Promise((r) => setTimeout(r, 250));
}
{
  const db = openDatabase(root);
  const states = db.prepare("SELECT capture_state AS state, COUNT(*) AS n FROM sessions GROUP BY 1").all();
  db.close();
  console.log(`  worker outcome: ${JSON.stringify(states)}`);
  const log = path.join(root, ".skry", "logs", "hooks.log");
  if (fs.existsSync(log)) console.log(fs.readFileSync(log, "utf8").split("\n").slice(0, 5).join("\n"));
}
try {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
} catch {
  // The worker still holds the database; it exits once its queue is empty.
  console.log(`  left for the worker to finish: ${root}`);
}

