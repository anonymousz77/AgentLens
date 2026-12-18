// Shared helpers for the committed benchmarks (DESIGN §9).
// Every benchmark prints a human summary and writes one JSON result file with
// the raw samples, so a reported number can be recomputed from the commit.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export interface Summary {
  n: number;
  min: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  mean: number;
}

/** Nearest-rank percentile on a copy of the samples. */
export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return Number.NaN;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1]!;
}

export function summarize(samples: readonly number[]): Summary {
  const s = [...samples].sort((a, b) => a - b);
  const sum = s.reduce((a, b) => a + b, 0);
  return {
    n: s.length,
    min: s[0] ?? Number.NaN,
    p50: percentile(s, 50),
    p95: percentile(s, 95),
    p99: percentile(s, 99),
    max: s[s.length - 1] ?? Number.NaN,
    mean: s.length ? sum / s.length : Number.NaN,
  };
}

/** Deterministic PRNG (mulberry32) so generated inputs are the same on every run. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface Machine {
  platform: string;
  release: string;
  arch: string;
  cpu: string;
  cores: number;
  memoryGiB: number;
  node: string;
  git: string;
  ci: boolean;
  runner: string | null;
  /** Active Windows power scheme (e.g. "Balanced", "Silent"); null elsewhere. */
  powerScheme: string | null;
  /** 1-minute load average at the end of the run (not available on Windows). */
  loadAvg1m: number | null;
}

export function machine(): Machine {
  let git = "unknown";
  try {
    git = execFileSync("git", ["--version"], { encoding: "utf8", windowsHide: true }).trim();
  } catch {
    /* git missing: reported as unknown */
  }
  const cpus = os.cpus();
  // Laptops throttle hard in power-saving schemes; record which one was active.
  let powerScheme: string | null = null;
  if (process.platform === "win32") {
    try {
      const out = execFileSync("powercfg", ["/getactivescheme"], { encoding: "utf8", windowsHide: true });
      powerScheme = /\(([^)]+)\)\s*$/.exec(out.trim())?.[1] ?? null;
    } catch {
      /* not available */
    }
  }
  const [load1] = os.loadavg();
  return {
    platform: process.platform,
    release: os.release(),
    arch: process.arch,
    cpu: cpus[0]?.model.trim() ?? "unknown",
    cores: cpus.length,
    memoryGiB: Math.round((os.totalmem() / 2 ** 30) * 10) / 10,
    node: process.version,
    git,
    ci: process.env["CI"] === "true",
    runner: process.env["RUNNER_OS"] ? `${process.env["RUNNER_OS"]}/${process.env["RUNNER_ARCH"] ?? "?"}` : null,
    powerScheme,
    loadAvg1m: process.platform === "win32" ? null : load1 ?? null,
  };
}

export const BENCH_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export interface BenchRecord {
  bench: string;
  budget: string;
  met: boolean | null;
  summary: Record<string, unknown>;
  samples?: Record<string, number[]>;
}

/**
 * Writes bench/results/<label>/<bench>.json. The label defaults to the
 * platform plus "local" or "ci" and can be set with SKRY_BENCH_LABEL.
 */
export function writeResult(rec: BenchRecord): string {
  const label =
    process.env["SKRY_BENCH_LABEL"] ??
    `${process.platform}-${process.env["CI"] === "true" ? "ci" : "local"}`;
  const dir = path.join(BENCH_ROOT, "results", label);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${rec.bench}.json`);
  const doc = { ...rec, measuredAt: new Date().toISOString(), machine: machine() };
  fs.writeFileSync(file, JSON.stringify(doc, null, 2) + "\n");
  return file;
}

export function fmtMs(ms: number): string {
  return ms < 1 ? `${(ms * 1000).toFixed(1)} µs` : `${ms.toFixed(2)} ms`;
}

export function tmpDir(prefix: string): string {
  const base = process.env["SKRY_BENCH_TMP"] ?? os.tmpdir();
  return fs.mkdtempSync(path.join(base, prefix));
}
