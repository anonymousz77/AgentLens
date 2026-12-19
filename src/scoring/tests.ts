import type { Check } from "../types";

/**
 * The baseline and final test results to compare, or null when there is
 * nothing to compare. Test output Skry did not recognise is missing data,
 * which is never penalised: an unrecognised baseline says nothing, and so
 * does a final run that exited cleanly. A final run that failed without a
 * recognisable summary produced no results, which reads as zero tests (a
 * build break after a clean baseline), never as one synthetic failure.
 */
export function comparableTests(baseline: Check[], final: Check[]): { b: Check; f: Check } | null {
  const b = baseline.find((c) => c.kind === "test");
  const f = final.find((c) => c.kind === "test");
  if (b === undefined || f === undefined || b.unparsed) return null;
  if (!f.unparsed) return { b, f };
  if (f.failed === 0) return null;
  return { b, f: { ...f, passed: 0, failed: 0, total: 0 } };
}
