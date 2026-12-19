import type { ParseResult } from "./types";

// Test runners colourise output even when not in a TTY; strip ANSI before parsing.
const ANSI_RE = /\x1b\[[0-9;]*m/g;

/** Output without colour codes and with \n line endings. */
export function plainText(output: string): string {
  return output.replace(ANSI_RE, "").replace(/\r\n?/g, "\n");
}

/** Passed and failed tests read from one runner's summary. */
export interface TestCounts {
  passed: number;
  failed: number;
}

/**
 * The result for test output that matched no known format. A non-zero exit
 * keeps one synthetic failure so that a crashed runner is never recorded as
 * clean; either way the result is marked unparsed.
 */
export function unparsedResult(exitCode: number): ParseResult {
  const failed = exitCode === 0 ? 0 : 1;
  return { passed: 0, failed, total: failed, coverage_pct: null, unparsed: true };
}

/** Builds a result from counts; skipped and todo tests are never part of the total. */
export function fromCounts(counts: TestCounts, coverage_pct: number | null): ParseResult {
  return { passed: counts.passed, failed: counts.failed, total: counts.passed + counts.failed, coverage_pct };
}

/**
 * The "All files" row of a coverage table: istanbul's text reporter (Vitest,
 * Jest: "All files |  82.50 | ...") or node --test's ("ℹ all files |  83.33 | ...").
 * The first column is read: statements for istanbul, lines for node.
 */
export function parseCoverage(plain: string): number | null {
  const m = plain.match(/all files[ \t]*\|[ \t]*([\d.]+)/i);
  if (!m || m[1] === undefined) return null;
  const pct = parseFloat(m[1]);
  return isNaN(pct) ? null : pct;
}

/** The count before `name` in a summary such as "3 failed, 2 passed", or 0. */
export function countNamed(summary: string, name: string): number {
  const m = summary.match(new RegExp(`(\\d+) ${name}\\b`));
  return m ? parseInt(m[1]!, 10) : 0;
}
