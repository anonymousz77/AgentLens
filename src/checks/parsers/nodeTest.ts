import { fromCounts, parseCoverage, plainText, unparsedResult, type TestCounts } from "./common";
import type { ParseResult } from "./types";

// node --test's closing counts, with the spec reporter ("ℹ tests 3", "ℹ pass 1",
// "ℹ fail 2", "ℹ cancelled 0") or TAP ("# tests 3", "# pass 1", ...; tape
// writes "# pass  1"). Skipped and todo tests are counted apart and ignored.
const COUNT_RE = /^[ \t]*(?:ℹ|#)[ \t]+(tests|pass|fail|cancelled)[ \t]+(\d+)[ \t]*$/gm;

/** Counts from node's test runner summary, or null when the output has none. */
export function readNodeTest(plain: string): TestCounts | null {
  let found = false;
  let passed = 0;
  let failed = 0;
  for (const m of plain.matchAll(COUNT_RE)) {
    const n = parseInt(m[2]!, 10);
    if (m[1] === "tests") found = true;
    else if (m[1] === "pass") passed += n;
    // A cancelled test (timeout, its parent failed) did not pass.
    else failed += n;
  }
  return found ? { passed, failed } : null;
}

export function parse(output: string, exitCode: number): ParseResult {
  const plain = plainText(output);
  const counts = readNodeTest(plain);
  return counts === null ? unparsedResult(exitCode) : fromCounts(counts, parseCoverage(plain));
}
