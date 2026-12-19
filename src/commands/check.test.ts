import { describe, expect, it } from "vitest";
import { formatResult } from "./check";

const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
const base = { kind: "test" as const, passed: 3, failed: 0, total: 3, coverage_pct: null, runtime_ms: 1200, raw_output: "" };

describe("formatResult", () => {
  it("marks results served from the cache", () => {
    expect(strip(formatResult({ ...base, cached: true }))).toContain("(cached, ran in 1200ms)");
    expect(strip(formatResult(base))).toContain("(1200ms)");
    expect(strip(formatResult(base))).not.toContain("cached");
  });

  it("says when the test output was not recognised instead of printing 0/0", () => {
    const clean = strip(formatResult({ ...base, passed: 0, failed: 0, total: 0, unparsed: true }));
    expect(clean).toContain("output not recognised");
    expect(clean).not.toContain("0/0");
    expect(strip(formatResult({ ...base, passed: 0, failed: 1, total: 1, unparsed: true }))).toMatch(/output not recognised.*command failed/);
  });
});

describe("session test deltas", () => {
  const check = (passed: number, failed: number, unparsed = 0) =>
    ({ id: "c", session_id: "s", kind: "test", phase: "final", passed, failed, total: passed + failed, coverage_pct: null, runtime_ms: null, raw_output: null, unparsed }) as const;

  it("never shows 0/0 for output that was not recognised", async () => {
    const { testDeltaLine, testCount } = await import("./session");
    expect(testCount(check(0, 0, 1))).toBe("not recognised");
    expect(testCount(check(0, 1, 1))).toBe("not recognised (failed)");
    expect(strip(testDeltaLine(check(0, 0, 1), check(0, 1, 1)))).toBe("  tests:       not recognised → not recognised (failed) (output not recognised)");
    expect(strip(testDeltaLine(check(2, 0), check(0, 2)))).toBe("  tests:       2/2 → 0/2 ↓");
  });
});
