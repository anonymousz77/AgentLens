import { describe, expect, it } from "vitest";
import { checkChange, phaseText } from "./checkText";
import type { Check, CheckDelta } from "../api/types";

const check = (passed: number, failed: number, extra: Partial<Check> = {}): Check => ({
  id: "c",
  session_id: "s",
  kind: "test",
  phase: "final",
  passed,
  failed,
  total: passed + failed,
  coverage_pct: null,
  runtime_ms: 1,
  raw_output: null,
  ...extra,
});

const delta = (baseline: Check | null, final: Check | null): CheckDelta => ({
  kind: "test",
  baseline,
  final,
  passed_delta: (final?.passed ?? 0) - (baseline?.passed ?? 0),
  failed_delta: (final?.failed ?? 0) - (baseline?.failed ?? 0),
  coverage_delta: null,
});

describe("phaseText", () => {
  it("shows passing tests out of the total", () => {
    expect(phaseText("test", check(3, 2))).toBe("3 / 5 passing");
    expect(phaseText("test", null)).toBe("did not run");
  });

  it("says when the test output was not recognised, never 0 / 0", () => {
    expect(phaseText("test", check(0, 0, { unparsed: 1 }))).toBe("output not recognised");
    expect(phaseText("test", check(0, 1, { unparsed: 1 }))).toBe("output not recognised · run failed");
  });

  it("says when no test ran and the run failed", () => {
    expect(phaseText("test", check(0, 0, { exit_code: 1 }))).toBe("no tests ran · run failed");
    expect(phaseText("test", check(0, 0, { exit_code: 0 }))).toBe("0 / 0 passing");
    expect(phaseText("test", check(0, 0, { exit_code: null }))).toBe("0 / 0 passing");
  });
});

describe("checkChange", () => {
  it("does not compare tests when either side's output was not recognised", () => {
    const c = checkChange(delta(check(0, 0, { unparsed: 1 }), check(0, 1, { unparsed: 1 })));
    expect(c.text).toBe("not compared");
    expect(c.tone).toBe("var(--text-dim)");
  });

  it("colours lost passing tests red", () => {
    expect(checkChange(delta(check(2, 0), check(0, 2)))).toEqual({ text: "−2 passing, +2 failing", tone: "var(--red)" });
  });
});
