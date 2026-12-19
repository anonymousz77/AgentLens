import { describe, it, expect } from "vitest";
import { parse } from "./pytest";

describe("pytest parser", () => {
  it("parses all-passing output", () => {
    const output = `
============================= test session starts ==============================
collected 5 items

test_foo.py .....                                                        [100%]

============================== 5 passed in 0.31s ===============================
`;
    const r = parse(output, 0);
    expect(r.passed).toBe(5);
    expect(r.failed).toBe(0);
    expect(r.total).toBe(5);
    expect(r.coverage_pct).toBeNull();
  });

  it("parses mixed pass/fail output", () => {
    const output = `
============================= test session starts ==============================
collected 7 items

test_foo.py ...                                                          [ 42%]
test_bar.py ..FF                                                         [100%]

=================================== FAILURES ===================================
FAILED test_bar.py::test_one - AssertionError
FAILED test_bar.py::test_two - AssertionError

========================= 5 passed, 2 failed in 1.23s ==========================
`;
    const r = parse(output, 1);
    expect(r.passed).toBe(5);
    expect(r.failed).toBe(2);
    expect(r.total).toBe(7);
  });

  it("parses failure-only output (no passed count in summary)", () => {
    const output = `
============================= test session starts ==============================
collected 3 items

test_foo.py FFF                                                          [100%]

========================= 3 failed in 0.45s ============================
`;
    const r = parse(output, 1);
    expect(r.passed).toBe(0);
    expect(r.failed).toBe(3);
    expect(r.total).toBe(3);
  });

  it("reports empty output with exit 0 as unparsed, not as a clean run", () => {
    expect(parse("", 0)).toEqual({ passed: 0, failed: 0, total: 0, coverage_pct: null, unparsed: true });
  });

  it("returns an unparsed 0/1 fallback for unparseable output with exit 1", () => {
    const r = parse("something went wrong", 1);
    expect(r.passed).toBe(0);
    expect(r.failed).toBe(1);
    expect(r.total).toBe(1);
    expect(r.unparsed).toBe(true);
  });

  it("parses coverage percentage from pytest-cov TOTAL line", () => {
    const output = `
============================== 4 passed in 0.52s ===============================

----------- coverage: platform linux, python 3.11 -----------
Name            Stmts   Miss Branch BrPart  Cover
---------------------------------------------------
src/foo.py         45      7     12      2    78%
TOTAL             100     12     20      3    85%
`;
    const r = parse(output, 0);
    expect(r.passed).toBe(4);
    expect(r.coverage_pct).toBeCloseTo(85);
  });

  it("parses pytest's real ordering (failed before passed)", () => {
    const output = `
FAILED tests/test_discounts.py::test_volume_tier_25 - assert 25000 == 23750
FAILED tests/test_money.py::test_format_usd_negative - AssertionError
3 failed, 19 passed in 0.12s
`;
    const r = parse(output, 1);
    expect(r.passed).toBe(19);
    expect(r.failed).toBe(3);
    expect(r.total).toBe(22);
  });

  it("counts errors as failures and ignores skipped and warnings entries in the summary line", () => {
    const output =
      "==== 2 failed, 40 passed, 3 skipped, 5 warnings, 1 error in 4.51s (0:00:04) ====";
    const r = parse(output, 1);
    expect(r.passed).toBe(40);
    expect(r.failed).toBe(3);
    expect(r.total).toBe(43);
  });

  it("parses coverage from a pytest-cov TOTAL line without branch columns", () => {
    const output = `
TOTAL                     65      7    89%
22 passed in 0.12s
`;
    const r = parse(output, 0);
    expect(r.passed).toBe(22);
    expect(r.coverage_pct).toBeCloseTo(89);
  });

  it("strips ANSI codes before parsing", () => {
    const output = "\x1b[32m5 passed\x1b[0m in 0.10s";
    const r = parse(output, 0);
    expect(r.passed).toBe(5);
    expect(r.failed).toBe(0);
  });
});

describe("pytest parser: line handling", () => {
  it("uses the last summary line and handles CRLF output", () => {
    const out = "3 failed in 1.0s\r\nrerun\r\n1 failed, 2 passed in 2.5s\r\n";
    expect(parse(out, 1)).toMatchObject({ passed: 2, failed: 1, total: 3 });
  });

  it("ignores a stray 'N passed' that is not a summary", () => {
    expect(parse("5 passed through the gate\n", 0)).toMatchObject({ total: 0 });
  });

  it("strips colour codes with several parameters", () => {
    expect(parse("\x1b[1;32m4 passed\x1b[0m\x1b[32m in 0.5s\x1b[0m", 0)).toMatchObject({ passed: 4, total: 4 });
  });

  it("reads TOTAL only at the start of a line", () => {
    expect(parse("1 passed in 0.1s\nNOT TOTAL 10 5 50%\n", 0).coverage_pct).toBeNull();
    expect(parse("1 passed in 0.1s\nTOTAL 10 5 50.5%\n", 0).coverage_pct).toBe(50.5);
  });

  it("counts multi-digit outcomes", () => {
    expect(parse("12 passed in 0.1s", 0).passed).toBe(12);
  });
});

describe("pytest parser: LF output", () => {
  it("uses the last summary line, not the first count anywhere", () => {
    const out = "3 failed in 1.0s\nrerun\n1 failed, 2 passed in 2.5s\n";
    expect(parse(out, 1)).toMatchObject({ passed: 2, failed: 1, total: 3 });
  });
});

describe("pytest parser: long lines", () => {
  it("skips a huge line instead of backtracking over it, and still finds the real summary", () => {
    const huge = "1 passed | ".repeat(50_000);
    const start = Date.now();
    const r = parse(`${huge}\n2 failed, 3 passed in 1.0s\n`, 1);
    expect(Date.now() - start).toBeLessThan(1000);
    expect(r).toMatchObject({ passed: 3, failed: 2, total: 5 });
  });
});

describe("pytest parser: summary line length limit", () => {
  const summary = "1 passed in 1.0s";
  it("reads a summary line of exactly 500 characters", () => {
    expect(parse(" ".repeat(500 - summary.length) + summary, 0)).toMatchObject({ passed: 1, total: 1 });
  });
  it("ignores one of 501 characters", () => {
    expect(parse(" ".repeat(501 - summary.length) + summary, 0)).toMatchObject({ passed: 0, total: 0 });
  });
});
