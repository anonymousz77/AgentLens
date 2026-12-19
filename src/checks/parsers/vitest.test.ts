import { describe, it, expect } from "vitest";
import { parse } from "./vitest";

describe("vitest parser", () => {
  it("parses passing output (no failures)", () => {
    const output = `
 ✓ src/foo.test.ts (3)
 ✓ src/bar.test.ts (2)

 Test Files  2 passed (2)
 Tests  5 passed (5)
 Duration  1.23s
`;
    const r = parse(output, 0);
    expect(r.passed).toBe(5);
    expect(r.failed).toBe(0);
    expect(r.total).toBe(5);
    expect(r.coverage_pct).toBeNull();
  });

  it("parses output with failures", () => {
    const output = `
 ✓ src/foo.test.ts (3)
 × src/bar.test.ts (2)

 Test Files  1 passed | 1 failed (2)
 Tests  3 passed | 2 failed (5)
 Duration  1.50s
`;
    const r = parse(output, 1);
    expect(r.passed).toBe(3);
    expect(r.failed).toBe(2);
    expect(r.total).toBe(5);
  });

  it("reports output without a test summary as unparsed, never as a clean run", () => {
    expect(parse("No tests found", 0)).toEqual({ passed: 0, failed: 0, total: 0, coverage_pct: null, unparsed: true });
  });

  it("parses coverage percentage from table", () => {
    const output = `
 Tests  4 passed (4)

----------------------|---------|----------|---------|---------|
File                  | % Stmts | % Branch | % Funcs | % Lines |
----------------------|---------|----------|---------|---------|
All files             |   82.50 |    75.00 |   90.00 |   82.50 |
 src/index.ts         |   82.50 |    75.00 |   90.00 |   82.50 |
----------------------|---------|----------|---------|---------|
`;
    const r = parse(output, 0);
    expect(r.passed).toBe(4);
    expect(r.coverage_pct).toBeCloseTo(82.5);
  });
});

describe("vitest parser: real output shapes", () => {
  it("reads failures listed before passes, as vitest prints them", () => {
    const r = parse(" Test Files  1 failed (1)\n      Tests  1 failed | 1 passed (2)\n", 1);
    expect(r).toMatchObject({ passed: 1, failed: 1, total: 2 });
  });

  it("reads a run where every test failed", () => {
    expect(parse("      Tests  3 failed (3)\n", 1)).toMatchObject({ passed: 0, failed: 3, total: 3 });
  });

  it("leaves skipped and todo tests out of the total", () => {
    const r = parse("      Tests  1 failed | 1 passed | 1 skipped | 1 todo (4)\n", 1);
    expect(r).toMatchObject({ passed: 1, failed: 1, total: 2 });
  });

  it("ignores the Test Files line", () => {
    expect(parse(" Test Files  2 passed (2)\n", 0)).toMatchObject({ total: 0 });
  });
});

describe("vitest parser: anchoring", () => {
  it("only reads a Tests line that starts the line", () => {
    expect(parse("not Tests  9 passed (9)", 0).total).toBe(0);
  });

  it("does not take a coverage row from the middle of a word", () => {
    expect(parse("Tests  1 passed (1)\nAll files | abc", 0).coverage_pct).toBeNull();
    expect(parse("Tests  1 passed (1)\nAll files | 91.25 | 3", 0).coverage_pct).toBe(91.25);
  });

  it("accepts tab-separated and spaced pipes", () => {
    expect(parse("\tTests\t2 failed|3 passed\t(5)", 1)).toMatchObject({ passed: 3, failed: 2, total: 5 });
  });
});
