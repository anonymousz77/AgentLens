// computeScore + detectRegressions per session, on a 1 MiB patch.
// Budget (DESIGN §9): p95 ≤ 2 ms per session, 10,000 iterations.
import { computeScore } from "../src/scoring/score";
import { detectRegressions } from "../src/scoring/regressions";
import { DEFAULT_CONFIG } from "../src/types";
import type { Check, CheckKind, CheckPhase } from "../src/types";
import { fmtMs, rng, summarize, writeResult } from "./lib/harness";

const ITERATIONS = Number(process.env["SKRY_BENCH_ITER"] ?? 10_000);
const WARMUP = 500;
const PATCH_BYTES = 1024 * 1024;

function check(kind: CheckKind, phase: CheckPhase, passed: number, failed: number, cov: number | null = null): Check {
  return {
    id: `${kind}-${phase}`,
    session_id: "bench",
    kind,
    phase,
    passed,
    failed,
    total: passed + failed,
    coverage_pct: cov,
    runtime_ms: 1000,
    raw_output: "",
  };
}

/** A unified diff of roughly `bytes` bytes over many source and test files. */
function makePatch(bytes: number, rand: () => number): string {
  const parts: string[] = [];
  let size = 0;
  let file = 0;
  while (size < bytes) {
    const isTest = file % 4 === 0;
    const p = isTest ? `src/module${file}/thing${file}.test.ts` : `src/module${file}/thing${file}.ts`;
    const lines: string[] = [
      `diff --git a/${p} b/${p}`,
      `index 1111111..2222222 100644`,
      `--- a/${p}`,
      `+++ b/${p}`,
    ];
    for (let h = 0; h < 4; h++) {
      const start = 1 + Math.floor(rand() * 500);
      lines.push(`@@ -${start},12 +${start},14 @@ export function f${h}() {`);
      for (let l = 0; l < 12; l++) {
        const r = rand();
        const body = `  const value${l} = compute(${Math.floor(rand() * 1e6)}, "${"x".repeat(20 + Math.floor(rand() * 40))}");`;
        lines.push(r < 0.3 ? `-${body}` : r < 0.65 ? `+${body}` : ` ${body}`);
      }
    }
    const chunk = lines.join("\n") + "\n";
    parts.push(chunk);
    size += chunk.length;
    file++;
  }
  return parts.join("");
}

const rand = rng(42);
const patch = makePatch(PATCH_BYTES, rand);
// A session that regresses on every dimension, so every scoring and
// regression branch runs (the expensive case).
const baseline = [check("test", "baseline", 480, 2, 81.5), check("type", "baseline", 0, 3), check("lint", "baseline", 0, 10)];
const final = [check("test", "final", 470, 14, 78.2), check("type", "final", 0, 9), check("lint", "final", 0, 25)];

function once(): void {
  computeScore({ baseline, final }, DEFAULT_CONFIG.scoring);
  detectRegressions(baseline, final, patch);
}

for (let i = 0; i < WARMUP; i++) once();
const samples: number[] = [];
for (let i = 0; i < ITERATIONS; i++) {
  const t0 = process.hrtime.bigint();
  once();
  samples.push(Number(process.hrtime.bigint() - t0) / 1e6);
}

const s = summarize(samples);
const met = s.p95 <= 2;
console.log(
  `scoring: patch ${(patch.length / 1024).toFixed(0)} KiB, ${s.n} iterations — p50 ${fmtMs(s.p50)}, p95 ${fmtMs(s.p95)}, p99 ${fmtMs(s.p99)}, max ${fmtMs(s.max)} — budget p95 ≤ 2 ms: ${met ? "met" : "NOT met"}`
);
const file = writeResult({
  bench: "scoring",
  budget: "computeScore + detectRegressions p95 <= 2 ms per session (1 MiB patch)",
  met,
  summary: { patchBytes: patch.length, iterations: ITERATIONS, warmup: WARMUP, ms: s },
  samples: { ms: samples.map((x) => Math.round(x * 1e4) / 1e4) },
});
console.log(`  -> ${file}`);
