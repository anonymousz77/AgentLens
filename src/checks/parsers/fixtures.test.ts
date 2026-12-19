import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { selectParsers } from "./index";
import type { ParseResult } from "./types";

// Real output captured from the tools themselves (Jest 30.5.2, Node 24.24.0's
// test runner with the spec and TAP reporters, Vitest 5.1.2, pytest 9.1.1), each
// with the exit code the run returned. Only the scratch directory's absolute
// path was replaced (by C:\work\demo); nothing else was edited.
const FIXTURES = path.resolve(__dirname, "..", "..", "..", "test", "fixtures", "parsers");
const read = (rel: string): string => fs.readFileSync(path.join(FIXTURES, rel), "utf8");

const js = selectParsers("js").test;
const python = selectParsers("python").test;

const counts = (passed: number, failed: number, coverage_pct: number | null = null): ParseResult => ({
  passed,
  failed,
  total: passed + failed,
  coverage_pct,
});

describe("JS test output (selectParsers('js').test)", () => {
  it.each<[string, number, ParseResult]>([
    // Jest: "Tests:       3 failed, 2 passed, 5 total", never the "Test Suites:" line.
    ["jest/pass.txt", 0, counts(2, 0)],
    ["jest/fail.txt", 1, counts(2, 3)],
    ["jest/fail-color.txt", 1, counts(2, 3)],
    // Skipped and todo tests did not run: not part of the total.
    ["jest/skip.txt", 0, counts(2, 0)],
    ["jest/coverage.txt", 0, counts(2, 0, 83.33)],
    // A suite that fails to load counts as one failure next to the tests that ran...
    ["jest/mixed.txt", 1, counts(2, 2)],
    // More than 20 suites: Jest repeats every failure under "Summary of all failing
    // tests"; the suite that failed to load is still one failure, not two.
    ["jest/many.txt", 1, counts(24, 2)],
    // ...and when nothing ran at all the run produced no results (a build break).
    ["jest/compile.txt", 1, counts(0, 0)],
    ["jest/notests.txt", 1, counts(0, 0)],
    // node --test, spec reporter (the default) and TAP, directly and through `npm test`.
    ["node-test/pass-spec.txt", 0, counts(2, 0)],
    ["node-test/pass-tap.txt", 0, counts(2, 0)],
    ["node-test/fail-spec.txt", 1, counts(1, 2)],
    ["node-test/fail-tap.txt", 1, counts(1, 2)],
    ["node-test/npm-fail.txt", 1, counts(1, 2)],
    ["node-test/skip-spec.txt", 1, counts(1, 1)],
    ["node-test/skip-tap.txt", 1, counts(1, 1)],
    // A test file with a syntax error is one failing test in node's runner.
    ["node-test/broken-spec.txt", 1, counts(1, 1)],
    ["node-test/broken-tap.txt", 1, counts(1, 1)],
    ["node-test/coverage-spec.txt", 0, counts(2, 0, 83.33)],
    ["node-test/coverage-tap.txt", 0, counts(2, 0, 83.33)],
    // Vitest: a file that fails to load is a "Failed Suite".
    ["vitest/mixed.txt", 1, counts(1, 1)],
    ["vitest/broken.txt", 1, counts(0, 0)],
  ])("%s (exit %i)", (file, exitCode, expected) => {
    expect(js(read(file), exitCode)).toEqual(expected);
  });

  it("counts one runner's load failures when another runner in the same output ran tests (monorepo)", () => {
    // Every Jest suite failed to load, Vitest's tests passed: the Jest breakage must not disappear.
    expect(js(read("jest/compile.txt") + read("node-test/pass-spec.txt"), 1)).toEqual(counts(2, 1));
    expect(js(read("vitest/broken.txt") + read("jest/pass.txt"), 1)).toEqual(counts(2, 1));
    expect(js(read("jest/compile.txt") + read("vitest/mixed.txt"), 1)).toEqual(counts(1, 2));
    // Both runners broke completely: still no results.
    expect(js(read("jest/compile.txt") + read("vitest/broken.txt"), 1)).toEqual(counts(0, 0));
  });

  it("leaves out the failure summary of every Jest run in the output", () => {
    expect(js(read("jest/many.txt") + read("jest/many.txt"), 1)).toEqual(counts(48, 4));
    expect(js(read("jest/many.txt") + read("jest/mixed.txt"), 1)).toEqual(counts(26, 4));
  });

  it("is not fooled by Jest's 'Test Suites:' line on its own", () => {
    const r = js("Test Suites: 3 failed, 3 total\n", 1);
    expect(r.unparsed).toBe(true);
  });
});

describe("pytest output (selectParsers('python').test)", () => {
  it.each<[string, number, ParseResult]>([
    // Errors in fixtures count as failures.
    ["pytest/setup.txt", 1, counts(1, 2)],
    // A collection error stops the run before any test: no results.
    ["pytest/collect.txt", 2, counts(0, 0)],
    ["pytest/empty.txt", 5, counts(0, 0)],
    ["pytest/skiponly.txt", 0, counts(0, 0)],
  ])("%s (exit %i)", (file, exitCode, expected) => {
    expect(python(read(file), exitCode)).toEqual(expected);
  });
});

describe("output no parser recognises", () => {
  for (const [name, parse] of [["js", js], ["python", python]] as const) {
    it(`${name}: is reported as unparsed, never as a clean 0/0`, () => {
      for (const output of ["", "hello\n", "Done in 2s\n"]) {
        expect(parse(output, 0)).toEqual({ passed: 0, failed: 0, total: 0, coverage_pct: null, unparsed: true });
        // A non-zero exit keeps one synthetic failure, so a crash is never clean.
        expect(parse(output, 1)).toEqual({ passed: 0, failed: 1, total: 1, coverage_pct: null, unparsed: true });
      }
    });
  }
});
