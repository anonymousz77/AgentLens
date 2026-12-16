# Benchmarks

These benchmarks back the performance budgets in [DESIGN §9](../docs/DESIGN.md#9-performance-budgets).
Each one prints a summary and writes a JSON file to `bench/results/<label>/`. The file holds the raw samples, the
summary, the time of the run and the machine it ran on, so you can recompute every number below from the
committed files. If a budget is missed, the miss is reported. Budgets are never relaxed to make a result pass.

```sh
npm run bench            # scoring, api, bisect
npm run bench:scoring
npm run bench:api
npm run bench:bisect
```

| Variable | Effect |
|---|---|
| `SKRY_BENCH_LABEL` | Results folder name. Default `<platform>-local`, or `<platform>-ci` when `CI=true`. |
| `SKRY_BENCH_TMP` | Where generated repositories and databases are created. Default: the OS temp directory. |
| `SKRY_BENCH_ITER` | Iterations for `scoring`. Default 10,000. |
| `SKRY_BENCH_SESSIONS`, `SKRY_BENCH_REQUESTS` | Size of the `api` run. Defaults 10,000 sessions and 100 requests per endpoint. |
| `SKRY_BENCH_KEEP=1` | Keep the repository `api` seeds (its path is printed) for inspection. |
| `SKRY_BENCH_COMMITS`, `SKRY_BENCH_POSITIONS` | Size of the `bisect` run. Defaults 1,000 commits; regression at commits 1, 250, 500, 777 and 1000. |

The [Benchmarks workflow](../.github/workflows/bench.yml) runs the same commands on `ubuntu-latest` every week,
whenever `main` changes in a benchmarked area, and on demand. Each run uploads its JSON files as an artifact.
CI does not fail on a missed budget, because shared runners are too noisy to gate on.

## Results

**Machine for these results:** Windows 11 (10.0.26100), 13th Gen Intel Core i7-13620H (16 logical cores), 15.6 GiB RAM,
Node 22.16.0, Git 2.55.0. The laptop was on mains power with other work running, so treat the tails as an upper bound.
Raw files are in [`results/win32-local/`](results/win32-local/).

| Benchmark | Budget | Result | Status |
|---|---|---|---|
| `computeScore` + `detectRegressions`, 1 MiB patch, 10,000 iterations | p95 ≤ 2 ms | p50 0.22 ms, p95 0.30 ms, p99 0.43 ms | met |
| `GET /api/sessions`, 10,000 sessions, 100 requests over HTTP (2.7 MiB body) | p95 ≤ 50 ms | p50 68 ms, p95 81 ms | **not met** |
| `GET /api/sessions/:id`, same database | (none) | p50 1.3 ms, p95 1.6 ms | — |
| `GET /api/stats`, same database | (none) | p50 61 ms, p95 73 ms | — |
| Bisection, 1,000-commit range, 5 regression positions | ≤ 11 probes | 9–10 probes, culprit correct at every position; 15–17 s each (about 1.7 s per probe) | met |

### What each benchmark measures

- **scoring:** one session that regresses tests, coverage, types and lint, scored against a generated 1 MiB unified
  diff spread over many files. This exercises every branch of `computeScore` and `detectRegressions`. Timed with
  `process.hrtime` after 500 warm-up runs. Inputs come from a seeded generator, so every run uses the same input.
- **api:** 10,000 sessions with diffs, six checks each and regressions on about 30% of them, written to a real
  `.skry/skry.db` (19.4 MiB). Each request goes through the dashboard's `handleApi` on a real `http` server and is
  timed until the last byte of the body arrives.
- **bisect:** a 1,001-commit repository built with `git fast-import`. A vitest test asserts that `status.txt` says
  `ok`, and one commit changes it to `bad`. `executeBisect` runs with the real commit enumeration and the real
  `runChecksAt`. Each probe creates a detached worktree, links dependencies, runs vitest through Skry's check
  pipeline and removes the worktree. The check cache is disabled (`SKRY_NO_CACHE=1`), so every probe really runs.
  A real project's test suite adds its own run time to each probe.

### The API budget is not met

On the first run, `/api/sessions` took p95 207 ms and `/api/stats` took p95 638 ms
([`api.before-fix.json`](results/win32-local/api.before-fix.json)). Both issued queries per session, roughly 3 to
40,000 queries per request. `listSessionOverview` now gets every value with three set-based queries and builds
plain objects. Spreading the driver's null-prototype rows had cost 26 ms by itself. After the fix, `/api/sessions`
is p95 81 ms (2.5× faster) and `/api/stats` is p95 73 ms (8.7× faster).

The rest of the time is spent reading 10,000 rows (about 23 ms for the sessions query alone) and sending a 2.7 MiB
JSON body. One response holding every session cannot meet 50 ms on this machine. Meeting the budget means
paginating `/api/sessions` and having the dashboard list load pages as you scroll. That change is tracked in the
README roadmap.

## Not yet measured

The hook wall time (`skry hook`, p95 ≤ 250 ms) and transcript ingest throughput (≥ 20 MB/s) budgets cover code
that ships with session capture ([docs/designs/capture.md](../docs/designs/capture.md)). Their benchmarks come in
the same pull requests as that code.
