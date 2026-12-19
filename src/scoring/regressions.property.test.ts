import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { detectRegressions, type DetectedRegression } from "./regressions";
import type { Check } from "../types";

const RANK: Record<DetectedRegression["severity"], number> = { low: 0, medium: 1, high: 2, critical: 3 };

function test(phase: Check["phase"], passed: number, failed: number): Check {
  return { id: "c", session_id: "s", kind: "test", phase, passed, failed, total: passed + failed, coverage_pct: null, runtime_ms: null, raw_output: null };
}

/** Highest severity raised for tests, or -1 when none. */
function testSeverity(bPassed: number, bFailed: number, regressed: number): number {
  const total = bPassed + bFailed;
  const fPassed = bPassed - regressed;
  const out = detectRegressions([test("baseline", bPassed, bFailed)], [test("final", fPassed, total - fPassed)], "");
  return Math.max(-1, ...out.map((r) => RANK[r.severity]));
}

/** A baseline (passing, failing) and a number of its passing tests that regressed, suite size unchanged. */
const run = fc
  .tuple(fc.integer({ min: 1, max: 400 }), fc.integer({ min: 0, max: 400 }))
  .chain(([passed, failed]) => fc.tuple(fc.constant(passed), fc.constant(failed), fc.integer({ min: 0, max: passed })));

describe("test regression severity", () => {
  it("is critical exactly when at least half of the baseline's passing tests regressed (at least one)", () => {
    fc.assert(
      fc.property(run, ([passed, failed, regressed]) => {
        const critical = regressed >= 1 && regressed * 2 >= passed;
        expect(testSeverity(passed, failed, regressed) === RANK.critical).toBe(critical);
      })
    );
  });

  it("is monotonic: more regressed tests never lower the severity", () => {
    fc.assert(
      fc.property(run, ([passed, failed, regressed]) => {
        fc.pre(regressed < passed);
        expect(testSeverity(passed, failed, regressed + 1)).toBeGreaterThanOrEqual(testSeverity(passed, failed, regressed));
      })
    );
  });

  it("is deterministic: the same results always give the same regressions", () => {
    fc.assert(
      fc.property(run, ([passed, failed, regressed]) => {
        const b = [test("baseline", passed, failed)];
        const f = [test("final", passed - regressed, failed + regressed)];
        expect(detectRegressions(b, f, "")).toEqual(detectRegressions(b, f, ""));
      })
    );
  });

  it("a build break is always critical", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 10_000 }), (passed) => {
        const out = detectRegressions([test("baseline", passed, 0)], [test("final", 0, 0)], "");
        expect(out.map((r) => r.severity)).toEqual(["critical"]);
      })
    );
  });
});
