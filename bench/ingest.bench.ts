// Claude Code transcript reading throughput on a generated 50 MB transcript.
// Budget (DESIGN §9): >= 20 MB/s on one core.
import fs from "node:fs";
import path from "node:path";
import { readClaudeTranscript } from "../src/capture/claudeTranscript";
import { writeLargeTranscript } from "../test/fixtures/capture/generate";
import { summarize, tmpDir, writeResult } from "./lib/harness";

const TARGET_BYTES = Number(process.env["SKRY_BENCH_INGEST_BYTES"] ?? 50 * 1000 * 1000);
const RUNS = Number(process.env["SKRY_BENCH_INGEST_RUNS"] ?? 10);
const WARMUP = 2;
const BUDGET_MBPS = 20;

const dir = tmpDir("skry-ingest-");
const file = path.join(dir, "transcript.jsonl");
try {
  const gen = writeLargeTranscript(file, TARGET_BYTES, 20261218);
  const bytes = fs.statSync(file).size;
  console.log(`transcript: ${(bytes / 1e6).toFixed(1)} MB, ${gen.lines.toLocaleString("en-US")} lines, ${gen.responses.toLocaleString("en-US")} responses`);

  const window = { startMs: 0, endMs: Number.MAX_SAFE_INTEGER };
  const mbps: number[] = [];
  const ms: number[] = [];
  for (let i = 0; i < WARMUP + RUNS; i++) {
    const t0 = process.hrtime.bigint();
    const usage = await readClaudeTranscript([file], window, "bench-session");
    const elapsed = Number(process.hrtime.bigint() - t0) / 1e6;
    if (usage.outputTokens !== gen.outputTokens || usage.parseStats?.malformed !== 0) {
      throw new Error(`reader result does not match the generated transcript: ${usage.outputTokens} vs ${gen.outputTokens}`);
    }
    if (i < WARMUP) continue;
    ms.push(Math.round(elapsed * 10) / 10);
    mbps.push(Math.round((bytes / 1e6 / (elapsed / 1000)) * 10) / 10);
  }
  const s = summarize(mbps);
  const t = summarize(ms);
  // The slowest run decides: a budget is a floor on throughput.
  const met = s.min >= BUDGET_MBPS;
  console.log(`throughput MB/s: min ${s.min}, p50 ${s.p50}, max ${s.max} (${RUNS} runs)  budget >= ${BUDGET_MBPS}: ${met ? "met" : "MISSED"}`);
  console.log(`wall time ms: p50 ${t.p50}, max ${t.max}`);
  const out = writeResult({
    bench: "ingest",
    budget: `Claude Code transcript reading >= ${BUDGET_MBPS} MB/s single core (generated ${(TARGET_BYTES / 1e6).toFixed(0)} MB transcript)`,
    met,
    summary: { bytes, lines: gen.lines, responses: gen.responses, runs: RUNS, warmup: WARMUP, mbps: s, ms: t },
    samples: { mbps, ms },
  });
  console.log(`wrote ${out}`);
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
