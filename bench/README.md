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
Node 22.16.0, Git 2.55.0, Windows power scheme "Silent" (recorded in each file). The laptop was otherwise idle, except
that a short unit-test run overlapped the first bisection position (see below). Raw files are in
[`results/win32-local/`](results/win32-local/).

| Benchmark | Budget | Result | Status |
|---|---|---|---|
| `computeScore` + `detectRegressions`, 1 MiB patch, 10,000 iterations | p95 ≤ 2 ms | p50 0.31 ms, p95 0.50 ms, p99 0.74 ms | met |
| `GET /api/sessions` (first page of 100), 10,000 sessions, 100 requests over HTTP (27.7 KiB body) | p95 ≤ 50 ms | p50 4.5 ms, p95 6.9 ms | met |
| `GET /api/sessions?limit=200` | p95 ≤ 50 ms | p50 5.2 ms, p95 9.7 ms | met |
| `GET /api/sessions` sorted by regressions, filtered, offset 3,000 (slowest shape) | p95 ≤ 50 ms | p50 19.7 ms, p95 25.7 ms | met |
| `GET /api/sessions/:id`, same database | (none) | p50 2.0 ms, p95 4.6 ms | — |
| `GET /api/stats`, same database (1.2 MiB body) | (none) | p50 57 ms, p95 77 ms | — |
| Bisection, 1,000-commit range, 5 regression positions | ≤ 11 probes | 9–10 probes, culprit correct at every position; 22–25 s each (about 2.5 s per probe) | met |

The first bisection position (regression at commit 1) took 42.8 s, 4.3 s per probe, because a unit-test run on the
same machine overlapped it. The other four positions ran alone.

### What each benchmark measures

- **scoring:** one session that regresses tests, coverage, types and lint, scored against a generated 1 MiB unified
  diff spread over many files. This exercises every branch of `computeScore` and `detectRegressions`. Timed with
  `process.hrtime` after 500 warm-up runs. Inputs come from a seeded generator, so every run uses the same input.
- **api:** 10,000 sessions with diffs, six checks each and regressions on about 30% of them, written to a real
  `.skry/skry.db` (19.4 MiB). Each request goes through the dashboard's `handleApi` on a real `http` server and is
  timed until the last byte of the body arrives. Three list shapes are measured: the dashboard's first page, a
  larger page, and the slowest combination the API accepts (sorted on a computed column, filtered, deep offset).
- **bisect:** a 1,001-commit repository built with `git fast-import`. A vitest test asserts that `status.txt` says
  `ok`, and one commit changes it to `bad`. `executeBisect` runs with the real commit enumeration and the real
  `runChecksAt`. Each probe creates a detached worktree, links dependencies, runs vitest through Skry's check
  pipeline and removes the worktree. The check cache is disabled (`SKRY_NO_CACHE=1`), so every probe really runs.
  A real project's test suite adds its own run time to each probe.

### How the API budget was met

The first measurement missed the budget by a wide margin: `/api/sessions` took p95 207 ms and `/api/stats` p95
638 ms ([`api.before-fix.json`](results/win32-local/api.before-fix.json)). Both issued queries per session, roughly
3 to 40,000 queries per request. `listSessionOverview` now gets every value with three set-based queries and builds
plain objects (spreading the driver's null-prototype rows had cost 26 ms by itself). That brought `/api/sessions`
to p95 81 ms and `/api/stats` to p95 73 ms ([`api.before-pagination.json`](results/win32-local/api.before-pagination.json)),
still over budget: the response held all 10,000 sessions in a 2.7 MiB body.

The session list is now paginated, sorted and filtered in SQL (100 rows by default, at most 500), and the dashboard
fetches the next page when you press "Load more". A page is p95 6.9 ms; the slowest accepted shape is p95 25.7 ms.

`/api/stats` has no budget. It still returns every session's score and cost for the dashboard's charts (1.2 MiB at
10,000 sessions), p95 77 ms.

The filter later moved from SQLite `LIKE`, which folds case for ASCII only, to a Unicode case fold registered
as a SQL function, so the server matches names the way the demo does. Re-measured on the same machine with Node
24.24.0 and the "Balanced" power plan, the slowest shape is p50 18.6 ms, p95 20.2 ms
([`api.unicode-filter.json`](results/win32-local/api.unicode-filter.json)). The table above keeps the earlier run,
so every row comes from one set of conditions.

## Not yet measured

The hook wall time (`skry hook`, p95 ≤ 250 ms) and transcript ingest throughput (≥ 20 MB/s) budgets cover code
that ships with session capture ([docs/designs/capture.md](../docs/designs/capture.md)). Their benchmarks come in
the same pull requests as that code.
