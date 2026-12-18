export type { ParseResult } from "./types";
import type { ParseResult } from "./types";

// Vitest colorizes output even when not in a TTY; strip ANSI before parsing.
const ANSI_RE = /\x1b\[[0-9;]*m/g;

export function parse(output: string, exitCode: number): ParseResult {
  const plain = output.replace(ANSI_RE, "");
  // The "Tests" line lists outcomes by name in vitest's own order, e.g.
  // "Tests  1 failed | 4 passed | 1 skipped | 1 todo (7)" or "Tests  5 passed (5)".
  // Read each count by name rather than by position.
  const m = plain.match(/^[ \t]*Tests[ \t]+(\d+ [a-z]+(?:[ \t]*\|[ \t]*\d+ [a-z]+)*)[ \t]*\((\d+)\)/m);
  if (!m) {
    if (exitCode === 0) {
      return { passed: 0, failed: 0, total: 0, coverage_pct: null };
    }
    return { passed: 0, failed: 1, total: 1, coverage_pct: null };
  }
  const outcome = (name: string): number => {
    const o = m[1]!.match(new RegExp(`(\\d+) ${name}\\b`));
    return o ? parseInt(o[1]!, 10) : 0;
  };
  const passed = outcome("passed");
  const failed = outcome("failed");
  // Skipped and todo tests did not run, so they are not part of the total: a run that skips
  // some tests must not look like a run in which they regressed (clean baselines assume
  // passed + failed = total, as the pytest parser reports).
  const total = passed + failed;

  const coverage_pct = parseCoverage(plain);
  return { passed, failed, total, coverage_pct };
}

function parseCoverage(plain: string): number | null {
  // Coverage table row: "All files |  82.50 | ..."
  const m = plain.match(/All files\s*\|\s*([\d.]+)/);
  if (!m || m[1] === undefined) return null;
  const pct = parseFloat(m[1]);
  return isNaN(pct) ? null : pct;
}
