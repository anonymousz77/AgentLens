import { describe, it, expect } from "vitest";
import { parseCICommandOpts } from "../commands/ci";
import { shouldFail } from "./gate";

describe("parseCICommandOpts + gate wiring", () => {
  it("string minScore '101' with score 73 → shouldFail returns true", () => {
    const parsed = parseCICommandOpts({ minScore: "101", fail: true });
    expect(shouldFail(73, [], parsed.minScore!, parsed.noFail!)).toBe(true);
  });

  it("string minScore '50' with score 73 → shouldFail returns false", () => {
    const parsed = parseCICommandOpts({ minScore: "50", fail: true });
    expect(shouldFail(73, [], parsed.minScore!, parsed.noFail!)).toBe(false);
  });

  it("parsed minScore is a number, not a string", () => {
    const parsed = parseCICommandOpts({ minScore: "101", fail: true });
    expect(typeof parsed.minScore).toBe("number");
    expect(parsed.minScore).toBe(101);
  });

  it("fail=true (--no-fail absent) → noFail is false", () => {
    const parsed = parseCICommandOpts({ minScore: "70", fail: true });
    expect(parsed.noFail).toBe(false);
  });

  it("fail=false (--no-fail passed) → noFail is true, gate ignores threshold", () => {
    const parsed = parseCICommandOpts({ minScore: "101", fail: false });
    expect(parsed.noFail).toBe(true);
    expect(shouldFail(73, [], parsed.minScore!, parsed.noFail!)).toBe(false);
  });
});

describe("default gate on a pull request that breaks the whole suite", () => {
  it("fails: 2 of 2 tests regressed scores 70 but is a critical regression", async () => {
    const { scorePR } = await import("./scorePR");
    const { DEFAULT_CONFIG } = await import("../types");
    const t = (passed: number, failed: number) => ({ kind: "test" as const, passed, failed, total: passed + failed, coverage_pct: null, runtime_ms: 1, raw_output: "" });
    // Clean-baseline mode synthesises "all passing" from the final total: 2/2 → 0/2.
    const result = await scorePR("/fake/repo", { runChecksOverride: () => [t(0, 2)] });
    expect(result.score).toBe(70);
    expect(result.regressions.map((r) => r.severity)).toEqual(["critical"]);
    expect(shouldFail(result.score, result.regressions, DEFAULT_CONFIG.ci.min_score, false)).toBe(true);
  });
});
