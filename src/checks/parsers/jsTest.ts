import { addCounts, fromCounts, parseCoverage, plainText, unparsedResult, type TestCounts } from "./common";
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
  let sum: TestCounts | null = null;
  for (const read of [readVitest, readJest, readNodeTest]) {
    const c = read(plain);
    if (c !== null) sum = sum === null ? c : addCounts(sum, c);
  }
  // Load failures are weighed against the tests of every runner together
  // (fromCounts), so one runner's complete breakage is never hidden.
  return sum !== null ? fromCounts(sum, parseCoverage(plain)) : unparsedResult(exitCode);
}
