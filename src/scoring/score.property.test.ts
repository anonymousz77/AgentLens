import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { computeScore } from "./score";
import { detectRegressions } from "./regressions";
import type { Check, CheckKind, ScoringConfig } from "../types";
import { DEFAULT_CONFIG } from "../types";

const nat = fc.integer({ min: 0, max: 500 });

function check(kind: CheckKind, passed: number, failed: number, coverage: number | null = null): Check {
  return {
    id: "c",
    session_id: "s",
    kind,
    phase: "baseline",
    passed,
    failed,
    total: passed + failed,
    coverage_pct: coverage,
    runtime_ms: null,
    raw_output: null,
  };
}

const coverage = fc.option(fc.integer({ min: 0, max: 1000 }).map((n) => n / 10), { nil: null });
const testCheck = fc
  .tuple(nat, nat, coverage)
  .map(([passed, failed, cov]) => check("test", passed, failed, cov));
const errorCheck = (kind: "type" | "lint") => nat.map((failed) => check(kind, 0, failed));

/** A run's checks: each kind present or missing, as with a repository that has no type checker. */
const checkSet = fc
  .tuple(
    fc.option(testCheck, { nil: undefined }),
    fc.option(errorCheck("type"), { nil: undefined }),
    fc.option(errorCheck("lint"), { nil: undefined })
  )
  .map((parts) => parts.filter((c): c is Check => c !== undefined));

const weight = fc.integer({ min: 0, max: 200 }).map((n) => n / 4);
const config: fc.Arbitrary<ScoringConfig> = fc.record({
  base_score: fc.integer({ min: 0, max: 150 }),
  test_regression_penalty: weight,
  new_failure_penalty: weight,
  build_break_penalty: weight,
  coverage_delta_weight: weight,
  type_error_delta_weight: weight,
  lint_error_delta_weight: weight,
});

const W = DEFAULT_CONFIG.scoring;
const score = (baseline: Check[], final: Check[], cfg: ScoringConfig = W) =>
  computeScore({ baseline, final }, cfg).score;

describe("computeScore properties", () => {
  it("is an integer in 0..100 for any checks and any weights", () => {
    fc.assert(
      fc.property(checkSet, checkSet, config, (baseline, final, cfg) => {
        const { score: s } = computeScore({ baseline, final }, cfg);
        expect(Number.isInteger(s)).toBe(true);
        expect(s).toBeGreaterThanOrEqual(0);
        expect(s).toBeLessThanOrEqual(100);
      })
    );
  });

  it("is deterministic and does not depend on input array order or mutate its input", () => {
    fc.assert(
      fc.property(checkSet, checkSet, config, (baseline, final, cfg) => {
        const snapshot = JSON.stringify({ baseline, final });
        const first = computeScore({ baseline, final }, cfg);
        const again = computeScore({ baseline: [...baseline].reverse(), final: [...final].reverse() }, cfg);
        expect(again).toEqual(first);
        expect(JSON.stringify({ baseline, final })).toBe(snapshot);
      })
    );
  });

  it("scores an unchanged run at the clamped base score", () => {
    fc.assert(
      fc.property(checkSet, config, (checks, cfg) => {
        const expected = Math.round(Math.min(100, Math.max(0, cfg.base_score)));
        const result = computeScore({ baseline: checks, final: checks }, cfg);
        expect(result.score).toBe(expected);
        expect(result.breakdown).toEqual([]);
      })
    );
  });

  it("breakdown deltas explain the score before clamping", () => {
    fc.assert(
      fc.property(checkSet, checkSet, config, (baseline, final, cfg) => {
        const { score: s, breakdown } = computeScore({ baseline, final }, cfg);
        const raw = cfg.base_score + breakdown.reduce((sum, item) => sum + item.delta, 0);
        expect(s).toBe(Math.round(Math.min(100, Math.max(0, raw))));
        for (const item of breakdown) expect(item.delta).not.toBe(0);
      })
    );
  });

  it("never rises when the final run gains failing tests (same total)", () => {
    fc.assert(
      fc.property(testCheck, nat, nat, checkSet, (base, moreFailed, other, rest) => {
        const better = check("test", base.passed + other, base.failed, base.coverage_pct);
        const moved = Math.min(moreFailed, better.passed);
        const worse = check("test", better.passed - moved, better.failed + moved, base.coverage_pct);
        const baseline = [base, ...rest.filter((c) => c.kind !== "test")];
        const withBetter = [better, ...rest.filter((c) => c.kind !== "test")];
        const withWorse = [worse, ...rest.filter((c) => c.kind !== "test")];
        expect(score(baseline, withWorse)).toBeLessThanOrEqual(score(baseline, withBetter));
      })
    );
  });

  it.each(["type", "lint"] as const)("never rises when the final run has more %s errors", (kind) => {
    fc.assert(
      fc.property(nat, nat, nat, (baseErrors, finalErrors, extra) => {
        const baseline = [check(kind, 0, baseErrors)];
        expect(score(baseline, [check(kind, 0, finalErrors + extra)])).toBeLessThanOrEqual(
          score(baseline, [check(kind, 0, finalErrors)])
        );
      })
    );
  });

  it("never falls when coverage rises", () => {
    fc.assert(
      fc.property(nat, nat, fc.integer({ min: 0, max: 100 }), fc.integer({ min: 0, max: 100 }), (passed, failed, a, b) => {
        const lo = Math.min(a, b);
        const hi = Math.max(a, b);
        const baseline = [check("test", passed, failed, 50)];
        expect(score(baseline, [check("test", passed, failed, hi)])).toBeGreaterThanOrEqual(
          score(baseline, [check("test", passed, failed, lo)])
        );
      })
    );
  });

  it("never rises when a penalty weight grows", () => {
    const penalties = [
      "test_regression_penalty",
      "new_failure_penalty",
      "build_break_penalty",
      "type_error_delta_weight",
      "lint_error_delta_weight",
    ] as const;
    fc.assert(
      fc.property(
        checkSet,
        checkSet,
        config,
        fc.constantFrom(...penalties),
        fc.integer({ min: 1, max: 100 }),
        (baseline, final, cfg, key, extra) => {
          // Removing errors is a reward weighted by the same constant, so only
          // compare runs that do not improve type/lint counts.
          const improves = (kind: CheckKind) => {
            const b = baseline.find((c) => c.kind === kind);
            const f = final.find((c) => c.kind === kind);
            return b !== undefined && f !== undefined && f.failed < b.failed;
          };
          fc.pre(!improves("type") && !improves("lint"));
          const heavier = { ...cfg, [key]: cfg[key] + extra };
          expect(score(baseline, final, heavier)).toBeLessThanOrEqual(score(baseline, final, cfg));
        }
      )
    );
  });

  it("with every weight at zero only the base score remains", () => {
    const zero: ScoringConfig = {
      base_score: 80,
      test_regression_penalty: 0,
      new_failure_penalty: 0,
      build_break_penalty: 0,
      coverage_delta_weight: 0,
      type_error_delta_weight: 0,
      lint_error_delta_weight: 0,
    };
    fc.assert(
      fc.property(checkSet, checkSet, (baseline, final) => {
        expect(score(baseline, final, zero)).toBe(80);
      })
    );
  });

  it("missing data is never penalised: no baseline test check means no test or coverage deltas", () => {
    fc.assert(
      fc.property(checkSet, testCheck, (rest, finalTest) => {
        const baseline = rest.filter((c) => c.kind !== "test");
        const withTest = [...baseline.filter((c) => c.kind !== "test"), finalTest];
        expect(score(baseline, withTest)).toBe(score(baseline, baseline.filter((c) => c.kind !== "test")));
      })
    );
  });
});

describe("detectRegressions properties", () => {
  it("reports exactly when the score has a penalty for the same dimension", () => {
    fc.assert(
      fc.property(checkSet, checkSet, (baseline, final) => {
        const regressions = detectRegressions(baseline, final, "");
        const breakdown = computeScore({ baseline, final }, W).breakdown;
        const penalties = breakdown.filter((b) => b.delta < 0 && !b.reason.startsWith("coverage"));
        expect(regressions.length > 0).toBe(penalties.length > 0);
      })
    );
  });

  it("is deterministic, ordered by severity and only attributes files present in the diff", () => {
    const order = ["critical", "high", "medium", "low"];
    const diff = fc
      .array(fc.stringMatching(/^[a-z]{1,8}(\/[a-z]{1,8}){0,2}\.(ts|py)$/), { maxLength: 4 })
      .map((paths) => paths.map((p) => `diff --git a/${p} b/${p}\n--- a/${p}\n+++ b/${p}\n@@ -1 +1 @@\n-a\n+b\n`).join(""));
    fc.assert(
      fc.property(checkSet, checkSet, diff, (baseline, final, patch) => {
        const first = detectRegressions(baseline, final, patch);
        expect(detectRegressions(baseline, final, patch)).toEqual(first);
        const ranks = first.map((r) => order.indexOf(r.severity));
        expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
        for (const r of first) {
          if (r.file !== null) expect(patch).toContain(`b/${r.file}\n`);
          else expect(patch).not.toContain("diff --git");
        }
      })
    );
  });

  it("never throws on arbitrary diff text", () => {
    fc.assert(
      fc.property(checkSet, checkSet, fc.string({ maxLength: 400 }), (baseline, final, patch) => {
        expect(() => detectRegressions(baseline, final, patch)).not.toThrow();
      })
    );
  });
});
