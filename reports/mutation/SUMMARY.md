# Mutation testing report

Stryker 10.1.1 with the Vitest runner, run on 2026-12-18 on Node 24.24.0 (`npm run mutation`, concurrency 2,
1 min 48 s from a cold start before the last two test additions). Mutated modules: `src/scoring/score.ts`, `src/scoring/regressions.ts`,
`src/checks/parsers/*.ts`, `src/bisect/bisect.ts`. Tests run: the suites listed in `vitest.mutation.config.ts`.

**Mutation score: 95.46 %** (523 killed, 3 timed out, 24 survived, 1 not covered; 551 mutants).
The run fails below 90 % (`thresholds.break` in `stryker.config.json`).

```
                 | % Mutation score |          |           |            |          |          |
File             |  total | covered | # killed | # timeout | # survived | # no cov | # errors |
-----------------|--------|---------|----------|-----------|------------|----------|----------|
All files        |  95.46 |   95.64 |      523 |         3 |         24 |        1 |        0 |
 bisect          |  85.00 |   89.47 |       16 |         1 |          2 |        1 |        0 |
  bisect.ts      |  85.00 |   89.47 |       16 |         1 |          2 |        1 |        0 |
 checks          |  95.77 |   95.77 |      202 |         2 |          9 |        0 |        0 |
  parsers        |  95.77 |   95.77 |      202 |         2 |          9 |        0 |        0 |
   eslint.ts     |  92.31 |   92.31 |       23 |         1 |          2 |        0 |        0 |
   index.ts      | 100.00 |  100.00 |        8 |         0 |          0 |        0 |        0 |
   mypy.ts       | 100.00 |  100.00 |       25 |         0 |          0 |        0 |        0 |
   pytest.ts     |  92.45 |   92.45 |       49 |         0 |          4 |        0 |        0 |
   ruff.ts       |  96.88 |   96.88 |       30 |         1 |          1 |        0 |        0 |
   tsc.ts        | 100.00 |  100.00 |       13 |         0 |          0 |        0 |        0 |
   vitest.ts     |  96.43 |   96.43 |       54 |         0 |          2 |        0 |        0 |
 scoring         |  95.91 |   95.91 |      305 |         0 |         13 |        0 |        0 |
  regressions.ts |  98.82 |   98.82 |      168 |         0 |          2 |        0 |        0 |
  score.ts       |  92.57 |   92.57 |      137 |         0 |         11 |        0 |        0 |
-----------------|--------|---------|----------|-----------|------------|----------|----------|
```

Raw results: `mutation.json` (mutation-testing-report-schema), browsable report: `mutation.html`.

## What the first run (83.61 %) found

The first run, before any test was added for it, found two real defects and many untested behaviours (a third defect, in the vitest parser, had already been found by the property tests in `src/checks/parsers/parsers.property.test.ts`):

- `src/scoring/regressions.ts`: a test file in a top-level `tests/` directory was not recognised as a test file
  (the pattern needed a leading `/`), so regressions were attributed to source files. Fixed.
- `src/checks/parsers/tsc.ts`: a `tsc` crash (non-zero exit, no diagnostics) was reported as a clean check. Fixed.
- `src/checks/parsers/vitest.ts` (found by the property tests): vitest prints failures before passes
  (`Tests  1 failed | 4 passed (5)`) and may add `skipped` and `todo`; the old pattern only matched
  `passed | failed`, so any failing run was reported as one failure out of one test. Fixed by reading each count by name; skipped and todo tests are left out of the total (as pytest's are), because a clean-baseline comparison treats a smaller `passed` than `total` as regressions.
- `src/checks/parsers/pytest.ts` (found on CI by the adversarial-input property test): a megabyte-long line of repeated `1 passed` took seconds to scan (quadratic backtracking). Lines over 500 characters are now skipped.

## Surviving mutants (24), the uncovered one (1), and why they stay

All were reviewed. None changes observable behaviour:

- `score.ts` lines 63, 69, 86, 101, 103, 117, 119 (11): `> 0` to `>= 0`, `< 0` to `<= 0`, or the branch forced to true. The
  scorer's `push()` ignores a zero delta, so a zero-count branch is a no-op; these are equivalent mutants.
- `bisect.ts` lines 16-17 (3: 2 survived, 1 not covered): the duplicate-probe guard. With a correct midpoint calculation it cannot trigger; it
  exists to turn a future logic error into a loud failure instead of an infinite loop.
- `eslint.ts`, `pytest.ts`, `ruff.ts`, `vitest.ts` (9): regex mutations that match the same inputs (the leading count of an
  ESLint summary is never read; `\d` versus `\d+` before `passed`; a shorter character class after an ANSI prefix that is
  already matched) and `m[1] === undefined` style guards for a capture group that always participates once the
  pattern matched.
- `regressions.ts` lines 24 and 46 (2): dropping a `$` anchor after a greedy `.+` or `.*`, which cannot match across a newline.
