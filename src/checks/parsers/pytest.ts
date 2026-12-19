import { countNamed, plainText, unparsedResult } from "./common";
import type { ParseResult } from "./types";

// pytest's final summary line, e.g. "3 failed, 19 passed, 1 error, 2 warnings in 0.12s",
// "1 skipped in 0.01s" or "no tests ran in 0.00s". pytest orders outcomes itself
// (failed before passed), so counts are read by name rather than by position.
// A real summary line is short. Longer lines are skipped: the pattern below backtracks
// quadratically on a megabyte-long line of repeated "1 passed" (found by a property test).
const MAX_SUMMARY_LINE = 500;
const SUMMARY_LINE_RE =
  /(?:\d+ (?:passed|failed|errors?|skipped|xfailed|xpassed|deselected|warnings?)\b|no tests ran\b).*\bin [\d.]+s/;
// A collection error stops pytest before it runs any test.
const INTERRUPTED_RE = /^!+ Interrupted: \d+ errors? during collection !+$/m;

export function parse(output: string, exitCode: number): ParseResult {
  const plain = plainText(output);

  const summary = plain
    .split("\n")
    .reverse()
    .find((line) => line.length <= MAX_SUMMARY_LINE && SUMMARY_LINE_RE.test(line));

  if (summary === undefined) return unparsedResult(exitCode);

  const passed = countNamed(summary, "passed");
  // An error in a fixture's setup or teardown fails that test. After a
  // collection error nothing ran: the run produced no results.
  const errors = INTERRUPTED_RE.test(plain) ? 0 : countNamed(summary, "errors?");
  const failed = countNamed(summary, "failed") + errors;
  const coverage_pct = parseCoverage(plain);
  return { passed, failed, total: passed + failed, coverage_pct };
}

function parseCoverage(plain: string): number | null {
  // pytest-cov TOTAL row, with or without branch columns:
  //   "TOTAL    100     10    90%"
  //   "TOTAL    100     10     20     3    85%"
  const m = plain.match(/^TOTAL(?:\s+\d+)+\s+([\d.]+)%/m);
  if (!m || m[1] === undefined) return null;
  const pct = parseFloat(m[1]);
  return isNaN(pct) ? null : pct;
}
