import { describe, expect, it } from "vitest";
import { computeScore } from "./score";
import { detectRegressions } from "./regressions";
import type { Check, CheckKind } from "../types";
import { DEFAULT_CONFIG } from "../types";

const W = DEFAULT_CONFIG.scoring;

function c(kind: CheckKind, passed: number, failed: number, total = passed + failed, coverage_pct: number | null = null): Check {
  return { id: "i", session_id: "s", kind, phase: "baseline", passed, failed, total, coverage_pct, runtime_ms: null, raw_output: null };
}

const breakdown = (baseline: Check[], final: Check[]) => computeScore({ baseline, final }, W).breakdown;

describe("score breakdown wording and signs", () => {
  it("names regressions, new failures and the penalty for each", () => {
    // 3 fewer passing (regressions), 2 further failures beyond that: 5 failed in total.
    expect(breakdown([c("test", 10, 0)], [c("test", 7, 5, 12)])).toEqual([
      { reason: "new test failures (2)", delta: -2 * W.new_failure_penalty },
      { reason: "test regressions (3)", delta: -3 * W.test_regression_penalty },
    ]);
  });

  it("names the build break", () => {
    expect(breakdown([c("test", 4, 0)], [c("test", 0, 0)])).toEqual([
      { reason: "build break (test suite failed to run)", delta: -W.build_break_penalty },
    ]);
  });

  it("is not a build break when the baseline already failed or had no tests", () => {
    expect(breakdown([c("test", 3, 1)], [c("test", 0, 0)]).map((b) => b.reason)).not.toContain("build break (test suite failed to run)");
    expect(breakdown([c("test", 0, 0)], [c("test", 0, 0)])).toEqual([]);
  });

  it("does not count regressions when tests were removed (total shrank)", () => {
    expect(breakdown([c("test", 10, 0)], [c("test", 6, 0)])).toEqual([]);
  });

  it("formats coverage movement with an explicit sign", () => {
    expect(breakdown([c("test", 1, 0, 1, 80)], [c("test", 1, 0, 1, 84.5)])).toEqual([
      { reason: "coverage delta (+4.5pp)", delta: 4.5 * W.coverage_delta_weight },
    ]);
    expect(breakdown([c("test", 1, 0, 1, 80)], [c("test", 1, 0, 1, 76)])).toEqual([
      { reason: "coverage delta (-4.0pp)", delta: -4 * W.coverage_delta_weight },
    ]);
  });

  it("a dedicated coverage check takes precedence over the test check's coverage", () => {
    const base = [c("test", 1, 0, 1, 10), c("coverage", 0, 0, 0, 50)];
    const fin = [c("test", 1, 0, 1, 10), c("coverage", 0, 0, 0, 60)];
    expect(breakdown(base, fin)).toEqual([{ reason: "coverage delta (+10.0pp)", delta: 10 * W.coverage_delta_weight }]);
  });

  it("does not report unchanged coverage", () => {
    expect(breakdown([c("test", 1, 0, 1, 70)], [c("test", 1, 0, 1, 70)])).toEqual([]);
  });

  it.each([
    ["type", W.type_error_delta_weight],
    ["lint", W.lint_error_delta_weight],
  ] as const)("%s errors: penalise added, reward removed, ignore unchanged", (kind, weight) => {
    expect(breakdown([c(kind, 0, 1)], [c(kind, 0, 4)])).toEqual([{ reason: `${kind} errors added (3)`, delta: -3 * weight }]);
    expect(breakdown([c(kind, 0, 4)], [c(kind, 0, 1)])).toEqual([{ reason: `${kind} errors removed (3)`, delta: 3 * weight }]);
    expect(breakdown([c(kind, 0, 2)], [c(kind, 0, 2)])).toEqual([]);
  });

  it("sorts the breakdown by reason", () => {
    const reasons = breakdown(
      [c("test", 10, 0), c("type", 0, 0), c("lint", 0, 0)],
      [c("test", 8, 3, 11), c("type", 0, 1), c("lint", 0, 1)]
    ).map((b) => b.reason);
    expect(reasons).toEqual([...reasons].sort((a, b) => a.localeCompare(b)));
    expect(reasons).toHaveLength(4);
  });
});

const patch = [
  "diff --git a/src/app.ts b/src/app.ts",
  "--- a/src/app.ts",
  "+++ b/src/app.ts",
  "@@ -1,2 +1,2 @@ export function app()",
  "-a",
  "+b",
  "diff --git a/src/app.test.ts b/src/app.test.ts",
  "--- a/src/app.test.ts",
  "+++ b/src/app.test.ts",
  "@@ -9,1 +9,1 @@ describe(app)",
  "-x",
  "+y",
  "",
].join("\n");

describe("detectRegressions wording, severity and attribution", () => {
  it("pluralises correctly", () => {
    const one = detectRegressions([c("test", 5, 0)], [c("test", 4, 1)], "").map((r) => r.description);
    expect(one).toEqual(["1 test regressed (were passing, now failing)"]);
    const many = detectRegressions([c("test", 5, 0), c("type", 0, 0), c("lint", 0, 0)], [c("test", 3, 3, 6), c("type", 0, 2), c("lint", 0, 3)], "").map((r) => r.description);
    expect(many).toEqual([
      "1 new test failure introduced",
      "2 tests regressed (were passing, now failing)",
      "2 type errors introduced",
      "3 lint errors introduced",
    ]);
  });

  it("orders by severity, then description", () => {
    // 2 of 5 passing tests regressed: high. (Half or more would be critical.)
    const r = detectRegressions([c("test", 5, 0), c("type", 0, 0), c("lint", 0, 0)], [c("test", 3, 3, 6), c("type", 0, 1), c("lint", 0, 1)], "");
    expect(r.map((x) => x.severity)).toEqual(["high", "high", "medium", "low"]);
    expect(r[0]!.description < r[1]!.description).toBe(true);
  });

  it("a build break is critical and excludes other test findings", () => {
    const r = detectRegressions([c("test", 5, 0)], [c("test", 0, 0)], patch);
    expect(r).toEqual([
      { description: "Test suite failed to run (build break)", file: "src/app.ts", hunk: "@@ -1,2 +1,2 @@ export function app()", severity: "critical" },
    ]);
  });

  it("is not a build break when the baseline had failures or no tests", () => {
    expect(detectRegressions([c("test", 3, 1)], [c("test", 0, 0)], "").some((r) => r.severity === "critical")).toBe(false);
    expect(detectRegressions([c("test", 0, 0)], [c("test", 0, 0)], "")).toEqual([]);
  });

  it("attributes test regressions to test files and type/lint errors to source files", () => {
    const test = detectRegressions([c("test", 5, 0)], [c("test", 4, 1)], patch)[0]!;
    expect(test).toMatchObject({ file: "src/app.test.ts", hunk: "@@ -9,1 +9,1 @@ describe(app)" });
    const type = detectRegressions([c("type", 0, 0)], [c("type", 0, 1)], patch)[0]!;
    expect(type).toMatchObject({ file: "src/app.ts", hunk: "@@ -1,2 +1,2 @@ export function app()" });
    const lint = detectRegressions([c("lint", 0, 0)], [c("lint", 0, 1)], patch)[0]!;
    expect(lint).toMatchObject({ file: "src/app.ts" });
  });

  it("falls back to any file when there is no preferred kind, and to null with no diff", () => {
    const only = ["diff --git a/src/a.ts b/src/a.ts", "@@ -1 +1 @@", "-a", "+b", ""].join("\n");
    expect(detectRegressions([c("test", 5, 0)], [c("test", 4, 1)], only)[0]).toMatchObject({ file: "src/a.ts", hunk: "@@ -1 +1 @@" });
    expect(detectRegressions([c("test", 5, 0)], [c("test", 4, 1)], "no diff here")[0]).toMatchObject({ file: null, hunk: null });
  });

  it("recognises test files by name and by directory", () => {
    const names = ["a.spec.ts", "tests/x.ts", "pkg/__tests__/y.js", "pkg/test/z.py"];
    for (const name of names) {
      const p = [`diff --git a/src/main.ts b/src/main.ts`, "@@ -1 +1 @@", "-a", "+b", `diff --git a/${name} b/${name}`, "@@ -1 +1 @@", "-a", "+b", ""].join("\n");
      expect(detectRegressions([c("test", 5, 0)], [c("test", 4, 1)], p)[0]!.file, name).toBe(name);
    }
    const nonTest = "diff --git a/src/contest.ts b/src/contest.ts\n@@ -1 +1 @@\n-a\n+b\ndiff --git a/src/b.ts b/src/b.ts\n@@ -1 +1 @@\n-a\n+b\n";
    expect(detectRegressions([c("test", 5, 0)], [c("test", 4, 1)], nonTest)[0]!.file).toBe("src/contest.ts");
  });

  it("takes the hunk from the chosen file's own section only", () => {
    const p = ["diff --git a/src/a.ts b/src/a.ts", "index 1..2", "diff --git a/src/b.ts b/src/b.ts", "@@ -5 +5 @@ later", "-a", "+b", ""].join("\n");
    expect(detectRegressions([c("type", 0, 0)], [c("type", 0, 1)], p)[0]).toMatchObject({ file: "src/a.ts", hunk: null });
  });

  it("only treats 'diff --git' at the start of a line as a file header", () => {
    const p = "note: diff --git a/x b/y\n";
    expect(detectRegressions([c("type", 0, 0)], [c("type", 0, 1)], p)[0]!.file).toBeNull();
  });

  it("does not report an unchanged or reduced error count", () => {
    expect(detectRegressions([c("type", 0, 2)], [c("type", 0, 2)], "")).toEqual([]);
    expect(detectRegressions([c("lint", 0, 2)], [c("lint", 0, 2)], "")).toEqual([]);
  });

  it("counts only the growth in errors", () => {
    expect(detectRegressions([c("type", 0, 2)], [c("type", 0, 3)], "")[0]!.description).toBe("1 type error introduced");
    expect(detectRegressions([c("lint", 0, 2)], [c("lint", 0, 3)], "")[0]!.description).toBe("1 lint error introduced");
  });
});

describe("detectRegressions: further attribution", () => {
  const diff = (files: string[]) => files.map((f) => `diff --git a/${f} b/${f}\n@@ -1 +1 @@\n-a\n+b\n`).join("");

  it("attributes new failures to test files", () => {
    const r = detectRegressions([c("test", 5, 0)], [c("test", 5, 1, 6)], diff(["src/a.ts", "src/a.test.ts"]));
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ description: "1 new test failure introduced", file: "src/a.test.ts" });
  });

  it("does not treat a file with extra dots after .test as a test file", () => {
    const r = detectRegressions([c("test", 5, 0)], [c("test", 4, 1)], diff(["src/a.ts", "src/a.test.b.c"]));
    expect(r[0]!.file).toBe("src/a.ts");
  });

  it("finds a hunk header only at the start of a line", () => {
    const p = "diff --git a/src/a.ts b/src/a.ts\n+ see @@ x @@ in docs\n@@ -3 +3 @@ real\n";
    expect(detectRegressions([c("type", 0, 0)], [c("type", 0, 1)], p)[0]!.hunk).toBe("@@ -3 +3 @@ real");
  });
});
