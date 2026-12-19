import type { Check } from "../types";

/**
 * A test run that failed without producing results: unrecognised output from
 * a command that failed, or a recognised summary of zero tests (every suite
 * failed to load, pytest collection errors) from a command that exited
 * non-zero. An unknown exit code (older rows) is never read as a failure.
 */
export function failedWithoutResults(c: Pick<Check, "total" | "failed" | "unparsed" | "exit_code">): boolean {
  if (c.unparsed) return c.failed > 0;
  return c.total === 0 && c.exit_code != null && c.exit_code !== 0;
}

/**
 * The baseline and final test results to compare, or null when there is
 * nothing to compare. Test output Skry did not recognise is missing data,
 * which is never penalised: an unrecognised baseline says nothing, and so
 * does a final run that exited cleanly. A final run that failed without
 * producing results reads as zero tests, never as one synthetic failure, and
 * `noResults` is set: after a baseline with tests it is a build break.
 */
export function comparableTests(baseline: Check[], final: Check[]): { b: Check; f: Check; noResults: boolean } | null {
  const b = baseline.find((c) => c.kind === "test");
  const f = final.find((c) => c.kind === "test");
  if (b === undefined || f === undefined || b.unparsed) return null;
  if (f.unparsed && f.failed === 0) return null;
  if (!failedWithoutResults(f)) return { b, f, noResults: false };
  return { b, f: { ...f, passed: 0, failed: 0, total: 0 }, noResults: true };
}

/**
 * Build break: the baseline had tests and the final run produced none. After
 * a clean baseline any empty final run counts; after a baseline with failures
 * only one that failed without results (tests removed on purpose exit 0).
 */
export function isBuildBreak(t: { b: Check; f: Check; noResults: boolean }): boolean {
  return t.b.total > 0 && t.f.total === 0 && (t.b.failed === 0 || t.noResults);
}
