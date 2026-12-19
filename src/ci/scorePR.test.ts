import { describe, it, expect } from "vitest";
import { scorePR, toChecks } from "./scorePR";
import type { PreCheckResult } from "../pipeline";

function makeTestCheck(overrides: Partial<PreCheckResult> = {}): PreCheckResult {
  return {
    kind: "test",
    passed: 10,
    failed: 0,
    total: 10,
    coverage_pct: null,
    runtime_ms: 500,
    raw_output: "",
    ...overrides,
  };
}

function makeTypeCheck(overrides: Partial<PreCheckResult> = {}): PreCheckResult {
  return {
    kind: "type",
    passed: 0,
    failed: 0,
    total: 0,
    coverage_pct: null,
    runtime_ms: 200,
    raw_output: "",
    ...overrides,
  };
}

// ── toChecks helper ───────────────────────────────────────────────────────────

describe("toChecks", () => {
  it("converts PreCheckResult[] to Check[] with synthetic ids", async () => {
    const results = [makeTestCheck()];
    const checks = toChecks(results, "final");
    expect(checks).toHaveLength(1);
    expect(checks[0]!.id).toBe("ci-final-0");
    expect(checks[0]!.session_id).toBe("ci");
    expect(checks[0]!.phase).toBe("final");
    expect(checks[0]!.kind).toBe("test");
    expect(checks[0]!.passed).toBe(10);
    expect(checks[0]!.failed).toBe(0);
    expect(checks[0]!.total).toBe(10);
  });

  it("keeps the unparsed mark", () => {
    expect(toChecks([makeTestCheck({ passed: 0, failed: 1, total: 1, unparsed: true })], "final")[0]!.unparsed).toBe(1);
    expect(toChecks([makeTestCheck()], "final")[0]!.unparsed).toBe(0);
  });

  it("keeps the exit code", () => {
    expect(toChecks([makeTestCheck({ exit_code: 2 })], "final")[0]!.exit_code).toBe(2);
    expect(toChecks([makeTestCheck()], "final")[0]!.exit_code).toBeNull();
  });

  it("preserves coverage_pct", async () => {
    const results = [makeTestCheck({ coverage_pct: 75.5 })];
    const checks = toChecks(results, "baseline");
    expect(checks[0]!.coverage_pct).toBe(75.5);
  });
});

// ── scorePR — clean baseline mode ────────────────────────────────────────────

describe("scorePR (clean baseline)", () => {
  it("returns score=100 when all tests pass and no errors", async () => {
    const result = await scorePR("/fake/repo", {
      runChecksOverride: () => [makeTestCheck({ passed: 5, failed: 0, total: 5 })],
    });
    expect(result.score).toBe(100);
    expect(result.regressions).toHaveLength(0);
    expect(result.baselineMode).toBe("clean");
  });

  it("penalizes failing tests as new failures", async () => {
    // 2 out of 5 tests fail → new_failure_penalty applied
    const result = await scorePR("/fake/repo", {
      runChecksOverride: () => [makeTestCheck({ passed: 3, failed: 2, total: 5 })],
    });
    expect(result.score).toBeLessThan(100);
    expect(result.breakdown.some((b) => b.delta < 0)).toBe(true);
  });

  it("penalizes type errors", async () => {
    const result = await scorePR("/fake/repo", {
      runChecksOverride: () => [makeTypeCheck({ passed: 0, failed: 3, total: 3 })],
    });
    expect(result.score).toBeLessThan(100);
    // type_error_delta_weight=3 per error → 3 errors = -9 points
    const typeItem = result.breakdown.find((b) => b.reason.toLowerCase().includes("type"));
    expect(typeItem).toBeDefined();
    expect(typeItem!.delta).toBeLessThan(0);
  });

  it("returns finalChecks in the result", async () => {
    const fakeChecks = [makeTestCheck()];
    const result = await scorePR("/fake/repo", {
      runChecksOverride: () => fakeChecks,
    });
    expect(result.finalChecks).toEqual(fakeChecks);
  });

  it("treats a failing test run with unrecognised output as a suite that produced no results", async () => {
    const result = await scorePR("/fake/repo", {
      runChecksOverride: () => [makeTestCheck({ passed: 0, failed: 1, total: 1, unparsed: true })],
    });
    expect(result.regressions.map((r) => r.severity)).toEqual(["critical"]);
    expect(result.testNote).toMatch(/not recognised/);
  });

  it("fails a test run that exited non-zero after running no tests (every import broken)", async () => {
    // Vitest "Tests  no tests", Jest "Tests: 0 total", pytest collection errors: a recognised 0/0.
    const result = await scorePR("/fake/repo", {
      runChecksOverride: () => [makeTestCheck({ passed: 0, failed: 0, total: 0, exit_code: 1 })],
    });
    expect(result.regressions.map((r) => [r.severity, r.description])).toEqual([["critical", "Test suite failed to run (build break)"]]);
    expect(result.score).toBeLessThan(100);
  });

  it("keeps a test run that ran no tests and exited cleanly at 100", async () => {
    const result = await scorePR("/fake/repo", {
      runChecksOverride: () => [makeTestCheck({ passed: 0, failed: 0, total: 0, exit_code: 0 })],
    });
    expect(result.score).toBe(100);
    expect(result.regressions).toEqual([]);
  });

  it("does not score a passing test run whose output was not recognised", async () => {
    const result = await scorePR("/fake/repo", {
      runChecksOverride: () => [makeTestCheck({ passed: 0, failed: 0, total: 0, unparsed: true })],
    });
    expect(result.score).toBe(100);
    expect(result.regressions).toEqual([]);
  });

  it("handles empty check results (no detectable checks)", async () => {
    const result = await scorePR("/fake/repo", {
      runChecksOverride: () => [],
    });
    expect(result.score).toBe(100);
    expect(result.regressions).toHaveLength(0);
  });

  it("returns no regressions when multiple checks all pass", async () => {
    const result = await scorePR("/fake/repo", {
      runChecksOverride: () => [
        makeTestCheck({ passed: 10, failed: 0, total: 10 }),
        makeTypeCheck({ passed: 0, failed: 0, total: 0 }),
      ],
    });
    expect(result.score).toBe(100);
    expect(result.regressions).toHaveLength(0);
  });
});
