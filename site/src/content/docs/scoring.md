---
title: How scoring works
description: The rules, default weights and regression attribution behind every Skry score.
order: 2
---

A score compares two sets of check results from the same session: the **baseline** (before the agent worked) and
the **final** state. It starts at a base of 100, applies one adjustment per rule below, and is clamped to the range
0 to 100 and rounded. The function is pure: the same two sets of results always give the same score, and the
breakdown lists every adjustment that was applied. The [score calculator](/#scoring) on the home page runs this
exact function in your browser.

## Rules and default weights

| Rule | Default | When it applies |
|---|---|---|
| Base score | 100 | Always |
| Test regression | −15 each | Tests that passed in the baseline and fail now |
| New test failure | −8 each | Additional failures beyond the regressed tests |
| Build break | −40 | The baseline suite had tests and the final suite produced no results at all (see below) |
| Type errors | −3 per error added, +3 per error removed | Both phases ran a type checker |
| Lint errors | −1 per error added, +1 per error removed | Both phases ran a linter |
| Coverage | ±0.5 per percentage point | Both phases reported coverage |

Each weight is set in `.skry/config.json` under `scoring`:

```json
{
  "version": 1,
  "scoring": {
    "base_score": 100,
    "test_regression_penalty": 15,
    "new_failure_penalty": 8,
    "build_break_penalty": 40,
    "coverage_delta_weight": 0.5,
    "type_error_delta_weight": 3,
    "lint_error_delta_weight": 1
  }
}
```

## How tests are compared

Test runners report totals, not stable per-test identities, so Skry infers regressions from the counts and errs on
the side of not accusing the agent:

- **Regressed tests** are the drop in passing tests, counted only when the total did not shrink. A smaller total
  usually means tests were removed on purpose, which is not scored as a regression.
- **New failures** are any increase in failing tests beyond the regressed ones.
- A **build break** replaces both: the suite had tests before and could not run at all after. After a clean
  baseline any final run without results counts. After a baseline that already had failures, only a final run that
  failed without results does: the command exited non-zero and no test ran (every suite failed to load, pytest
  collection errors, or output Skry cannot read). A run that exits cleanly with no tests means tests were removed.
- **Missing data is never penalised.** If the baseline had no test, type or lint result, that rule is skipped, and
  coverage is compared only when both phases reported it.
- **Unrecognised test output is missing data, never 0 of 0.** Skry reads the summaries of Vitest, Jest, `node --test`
  (spec or TAP reporter, directly or through `npm test`) and pytest. When the baseline's test output matches none of
  them, or the final run exits cleanly with output it cannot read, the test rules are skipped. When the final run
  fails and its output cannot be read, the suite produced no results, which is a build break.
  The CLI's reports, the CI report and the dashboard say when the output was not recognised.
- **Skipped and todo tests** did not run, so they are not part of the total. A test file that fails to load (Jest's
  "Test suite failed to run", a Vitest failed suite, a pytest setup error) counts as one failing test next to the
  tests that ran, including those of another runner in the same output (a monorepo running Jest and Vitest); if no
  test ran at all, the suite produced no results.
- **In CI without a base** (clean-baseline mode) the baseline is every final test passing. A final run that failed
  without results is compared against at least one passing test, so a change that breaks every test import is a
  build break, never 0 of 0 against 0 of 0.

The aggregate approach has a known blind spot: if an agent adds new passing tests while breaking old ones, the
passing count can stay level and hide the regression. The score is a signal to look closer, not a proof.

## Regressions and severity

Alongside the score, every session gets a list of regressions:

| Severity | Raised for |
|---|---|
| critical | Build break: the test suite failed to run. Regressed tests, when at least half of the baseline's passing tests now fail (at least one) |
| high | Regressed tests, when fewer than half of the baseline's passing tests now fail, and new test failures |
| medium | Type errors introduced |
| low | Lint errors introduced |

The CI gate fails on any critical regression, whatever the score. A change that breaks the whole suite therefore
fails the gate even when its score stays at the threshold: with the default weights, 2 of 2 tests regressing scores
70, and the gate fails because the regression is critical. For example, with 10 passing tests in the baseline, 5 or
more regressed tests are critical and 4 are high.

Each regression is attributed to one file from the session's diff, with its first hunk: test regressions and new
failures go to the first changed test file, everything else to the first changed non-test file, falling back to the
first file of any kind. This is a pointer for review, not a proof of cause. When a session spans several commits,
`skry bisect` runs the check on each candidate commit to name the one that introduced the failure.

## Scores in the dashboard

The dashboard groups scores into three bands: 80 and above, 50 to 79, and below 50. The bands are presentation only;
the CI gate uses its own threshold (70 by default, see [CI](/docs/ci/)).

## Optional judge

`skry judge` asks a language model for qualitative scores on a session's diff. It is off by default, stored
separately, and never changes the deterministic score. `skry judge calibrate` measures the judge against
hand-labelled fixtures before you rely on it.
