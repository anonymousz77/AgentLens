import { countNamed, fromCounts, parseCoverage, plainText, unparsedResult, type TestCounts } from "./common";
import type { ParseResult } from "./types";

// "Tests:       3 failed, 1 skipped, 2 todo, 2 passed, 6 total" or "Tests:       0 total".
// "Test Suites: 2 failed, 2 total" does not match: the label must be exactly "Tests:".
const TESTS_RE = /^[ \t]*Tests:[ \t]+((?:\d+ [a-z]+, )*\d+ total)[ \t]*$/gm;
// A file that could not be loaded (syntax error, missing module): none of its tests ran.
const SUITE_FAILED_RE = /● Test suite failed to run/g;
const NO_TESTS_RE = /^No tests found, exiting with code/m;
// With more than 20 suites Jest repeats every failure, load failures included,
// under "Summary of all failing tests" just before the totals.
const FAILURE_SUMMARY_RE = /^Summary of all failing tests$[\s\S]*?(?=^Test Suites:)/gm;

/** Counts from Jest's summary, or null when the output has none. */
export function readJest(plain: string): TestCounts | null {
  let found = false;
  let passed = 0;
  let failed = 0;
  for (const m of plain.matchAll(TESTS_RE)) {
    found = true;
    passed += countNamed(m[1]!, "passed");
    failed += countNamed(m[1]!, "failed");
  }
  if (!found && !NO_TESTS_RE.test(plain)) return null;
  const details = plain.replace(FAILURE_SUMMARY_RE, "");
  return { passed, failed, loadFailures: details.match(SUITE_FAILED_RE)?.length ?? 0 };
}

export function parse(output: string, exitCode: number): ParseResult {
  const plain = plainText(output);
  const counts = readJest(plain);
  return counts === null ? unparsedResult(exitCode) : fromCounts(counts, parseCoverage(plain));
}
