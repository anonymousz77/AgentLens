import { describe, expect, it } from "vitest";
import { parse as jest } from "./jest";
import { parse as nodeTest } from "./nodeTest";
import { parse as pytest } from "./pytest";
import { parse as vitest } from "./vitest";

// Summary lines are recognised only where the runner prints them: at the
// start of a line, with nothing but whitespace after. Text that merely
// contains a summary (a test's own log line) is not a summary.
const counts = (passed: number, failed: number) => ({ passed, failed, total: passed + failed, coverage_pct: null });

describe("Jest summary line", () => {
  it("allows trailing whitespace and carriage-return line ends", () => {
    expect(jest("Tests:       1 failed, 2 passed, 3 total   \n", 1)).toEqual(counts(2, 1));
    expect(jest("Test Suites: 1 passed, 1 total\r\nTests:       2 passed, 2 total\r\n", 0)).toEqual(counts(2, 0));
    // A progress line overwritten with a bare carriage return.
    expect(jest("RUNS a.test.js\rTests:       2 passed, 2 total\n", 0)).toEqual(counts(2, 0));
  });

  it("ignores a summary embedded in other text", () => {
    expect(jest("console.log: Unit Tests: 2 passed, 2 total\n", 0).unparsed).toBe(true);
    expect(jest("Tests:       2 passed, 2 total, says the fixture\n", 0).unparsed).toBe(true);
    expect(jest("hint: No tests found, exiting with code 1\n", 1).unparsed).toBe(true);
  });
});

describe("node --test counts", () => {
  it("accepts tape's padded counts and trailing whitespace", () => {
    expect(nodeTest("# tests 3\n# pass  2\n# fail  1\n", 1)).toEqual(counts(2, 1));
    expect(nodeTest("ℹ tests 2 \nℹ pass 2\t\nℹ fail 0\n", 0)).toEqual(counts(2, 0));
  });

  it("ignores counts embedded in other text", () => {
    expect(nodeTest("log: # tests 3\n", 0).unparsed).toBe(true);
    expect(nodeTest("ℹ tests 3 of them\n", 0).unparsed).toBe(true);
    expect(nodeTest("# tests 2\n# pass 2 of 3\n# fail 0\n", 0)).toEqual(counts(0, 0));
  });
});

describe("Vitest summary lines", () => {
  it("ignores 'no tests' and failed-suite headers embedded in other text", () => {
    expect(vitest("log:  Tests  no tests\n", 1).unparsed).toBe(true);
    expect(vitest("      Tests  no tests yet\n", 1).unparsed).toBe(true);
    expect(vitest("x ⎯⎯ Failed Suites 2 ⎯⎯\n      Tests  3 passed (3)\n", 1)).toEqual(counts(3, 0));
  });

  it("accepts trailing whitespace after 'no tests'", () => {
    expect(vitest("      Tests  no tests  \n", 1)).toEqual(counts(0, 0));
  });

  it("does not count failed suites when every test that was found was skipped", () => {
    expect(vitest("⎯⎯⎯ Failed Suites 1 ⎯⎯⎯\n      Tests  3 skipped (3)\n", 1)).toEqual(counts(0, 0));
  });
});

describe("pytest", () => {
  it("only skips errors for an interruption pytest itself reports", () => {
    expect(pytest("note: !! Interrupted: 1 error during collection !!\n==== 1 passed, 1 error in 0.1s ====\n", 1)).toEqual(counts(1, 1));
    expect(pytest("!!! Interrupted: 1 error during collection !!! (more)\n==== 1 passed, 1 error in 0.1s ====\n", 1)).toEqual(counts(1, 1));
    expect(pytest("!!!!! Interrupted: 12 errors during collection !!!!!\n==== 12 errors in 0.1s ====\n", 2)).toEqual(counts(0, 0));
  });
});
