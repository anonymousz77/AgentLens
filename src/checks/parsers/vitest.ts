export type { ParseResult } from "./types";
import { countNamed, fromCounts, parseCoverage, plainText, unparsedResult, type TestCounts } from "./common";
import type { ParseResult } from "./types";

// The "Tests" line lists outcomes by name in vitest's own order, e.g.
// "Tests  1 failed | 4 passed | 1 skipped | 1 todo (7)" or "Tests  5 passed (5)".
// "Test Files  1 passed (1)" does not match: the word must be exactly "Tests".
const TESTS_RE = /^[ \t]*Tests[ \t]+(\d+ [a-z]+(?:[ \t]*\|[ \t]*\d+ [a-z]+)*)[ \t]*\(\d+\)/gm;
// Every test file failed to load: "Tests  no tests".
const NO_TESTS_RE = /^[ \t]*Tests[ \t]+no tests[ \t]*$/m;
// "⎯⎯⎯ Failed Suites 1 ⎯⎯⎯": files (or describe blocks) that failed outside a test.
const FAILED_SUITES_RE = /^[⎯-]+ Failed Suites (\d+) [⎯-]+/gm;

/** Counts from Vitest's summary, or null when the output has none. */
export function readVitest(plain: string): TestCounts | null {
  let found = false;
  let passed = 0;
  let failed = 0;
  for (const m of plain.matchAll(TESTS_RE)) {
    found = true;
    // Read each count by name rather than by position.
    passed += countNamed(m[1]!, "passed");
    failed += countNamed(m[1]!, "failed");
  }
  if (!found) return NO_TESTS_RE.test(plain) ? { passed: 0, failed: 0 } : null;
  // A suite that failed to load ran none of its tests: count it as one failure
  // next to the tests that did run. When no test ran at all the run produced
  // no results, which scoring reads as a build break.
  if (passed + failed > 0) {
    for (const m of plain.matchAll(FAILED_SUITES_RE)) failed += parseInt(m[1]!, 10);
  }
  return { passed, failed };
}

export function parse(output: string, exitCode: number): ParseResult {
  const plain = plainText(output);
  const counts = readVitest(plain);
  return counts === null ? unparsedResult(exitCode) : fromCounts(counts, parseCoverage(plain));
}
