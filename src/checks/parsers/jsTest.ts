import { fromCounts, parseCoverage, plainText, unparsedResult } from "./common";
import { readJest } from "./jest";
import { readNodeTest } from "./nodeTest";
import { readVitest } from "./vitest";
import type { ParseResult } from "./types";

/**
 * Test output of a JavaScript project: Vitest, Jest or node --test (spec or
 * TAP), run directly or through `npm test`. Summaries of every recognised
 * runner are added up, so a script that runs several (or one per workspace)
 * is counted in full. Output with no recognised summary is unparsed.
 */
export function parse(output: string, exitCode: number): ParseResult {
  const plain = plainText(output);
  let found = false;
  const sum = { passed: 0, failed: 0 };
  for (const read of [readVitest, readJest, readNodeTest]) {
    const c = read(plain);
    if (c === null) continue;
    found = true;
    sum.passed += c.passed;
    sum.failed += c.failed;
  }
  return found ? fromCounts(sum, parseCoverage(plain)) : unparsedResult(exitCode);
}
