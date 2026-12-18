import { describe, it, expect } from "vitest";
import { parse } from "./eslint";

describe("eslint parser", () => {
  it("returns zero errors for clean run", () => {
    const r = parse("", 0);
    expect(r.failed).toBe(0);
    expect(r.total).toBe(0);
  });

  it("parses 1 error from '2 problems (1 error, 1 warning)'", () => {
    const output = `
/project/src/foo.ts
  5:3  warning  'x' is defined but never used  no-unused-vars
  8:1  error    Unexpected console statement    no-console

✖ 2 problems (1 error, 1 warning)
`;
    const r = parse(output, 1);
    expect(r.failed).toBe(1);
    expect(r.total).toBe(1);
    expect(r.passed).toBe(0);
  });

  it("parses multiple errors", () => {
    const output = "✖ 5 problems (4 errors, 1 warning)";
    const r = parse(output, 1);
    expect(r.failed).toBe(4);
    expect(r.total).toBe(4);
  });
});

describe("eslint parser: summary line variants", () => {
  it.each([
    ["✖ 12 problems (3 errors, 9 warnings)", 3],
    ["✖ 1 problem (1 error, 0 warnings)", 1],
    ["✖ 10 problems (10 errors, 0 warnings)", 10],
    ["✖ 2 problems(2 errors, 0 warnings)", 2],
    ["3  problems  (3  errors, 0 warnings)", 3],
  ])("reads %s", (line, errors) => {
    expect(parse(line, 1)).toEqual({ passed: 0, failed: errors, total: errors, coverage_pct: null });
  });

  it("a warnings-only run with exit 0 is clean", () => {
    expect(parse("✖ 2 problems (0 errors, 2 warnings)", 0).failed).toBe(0);
  });
});

describe("eslint parser: singular forms are not mistaken for a crash", () => {
  it("reads '1 problem (1 error, ...)' even when the exit code is 0", () => {
    expect(parse("✖ 1 problem (1 error, 0 warnings)", 0).failed).toBe(1);
  });
});
