# Benchmarks

These benchmarks back the performance budgets in [DESIGN §9](../docs/DESIGN.md#9-performance-budgets).
Each one prints a summary and writes a JSON file to `bench/results/<label>/`. The file holds the raw samples, the
summary, the time of the run and the machine it ran on, so you can recompute every number below from the
committed files. If a budget is missed, the miss is reported. Budgets are never relaxed to make a result pass.

```sh
npm run bench            # scoring, api, bisect, snapshot, hook, ingest
npm run bench:scoring
npm run bench:api
npm run bench:bisect
npm run bench:snapshot   # SKRY_BENCH_SNAPSHOT_SIZES (default 1000,10000,50000), SKRY_BENCH_SNAPSHOT_RUNS (50)
npm run bench:hook       # builds the CLI first; SKRY_BENCH_HOOK_FILES (1000), SKRY_BENCH_HOOK_RUNS (50)
npm run bench:ingest     # SKRY_BENCH_INGEST_BYTES (50000000), SKRY_BENCH_INGEST_RUNS (10)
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

## Session capture: snapshot and hook

The hook budget (DESIGN §9) is p95 ≤ 250 ms of wall time for `skry hook`, measured as an agent runs it: a new Node
process of the built CLI, the event JSON on stdin, exit. Session boundaries also write a git snapshot, so the
snapshot is measured on its own as well, on generated repositories of 1,000, 10,000 and 50,000 files, with one
edited tracked file and one new untracked file per run. "Seeded" is the shipped path, which starts the snapshot's
temporary index from the user's index; "unseeded" builds it from scratch, for comparison.

**Linux, GitHub-hosted runner** (`ubuntu-latest`, AMD EPYC 9V74, 4 vCPUs, Node 22.24.0, Git 2.56.1; run
[50248343564](https://github.com/anonymousz77/AgentLens/actions/runs/50248343564), files in
[`results/linux-ci/`](results/linux-ci/)):

| Benchmark | Budget | Result | Status |
|---|---|---|---|
| `skry hook` PostToolUse (recorded only), 1,000 files, 50 runs | p95 ≤ 250 ms | p50 45.5 ms, p95 63.9 ms | met |
| `skry hook` SessionStart (snapshot + session row + worker start) | p95 ≤ 250 ms | p50 69.7 ms, p95 143.4 ms | met |
| `skry hook` SessionEnd | p95 ≤ 250 ms | p50 72.4 ms, p95 104.5 ms | met |
| Snapshot, 1,000 files, seeded | (part of the hook) | p50 13.7 ms, p95 17.6 ms | — |
| Snapshot, 10,000 files, seeded | | p50 32.0 ms, p95 44.7 ms | — |
| Snapshot, 50,000 files, seeded (unseeded: p95 409.8 ms) | | p50 107.7 ms, p95 117.9 ms | — |

**Windows, the laptop above** (Node 24.24.0, Git 2.55.0, power scheme "Balanced"; files in
[`results/win32-local/`](results/win32-local/)):

| Benchmark | Budget | Result | Status |
|---|---|---|---|
| `skry hook` PostToolUse, 1,000 files, 50 runs | p95 ≤ 250 ms | p50 106.1 ms, p95 154.5 ms | met |
| `skry hook` SessionStart | p95 ≤ 250 ms | p50 341.7 ms, p95 473.8 ms | **missed** |
| `skry hook` SessionEnd | p95 ≤ 250 ms | p50 348.1 ms, p95 437.4 ms | **missed** |
| `skry hook` PostToolUse, 50,000 files, 50 runs (`hook-50k.json`)¹ | p95 ≤ 250 ms | p50 76 ms, p95 86 ms | met |
| `skry hook` SessionStart, 50,000 files¹ | p95 ≤ 250 ms | p50 582 ms, p95 647 ms | **missed** |
| `skry hook` SessionEnd, 50,000 files¹ | p95 ≤ 250 ms | p50 580 ms, p95 656 ms | **missed** |
| Snapshot, 1,000 files, seeded | | p50 278 ms, p95 415 ms | — |
| Snapshot, 10,000 files, seeded (unseeded: p95 992 ms) | | p50 318 ms, p95 513 ms | — |
| Snapshot, 50,000 files, seeded (unseeded: p95 3,071 ms) | | p50 366 ms, p95 457 ms | — |

¹ The 50,000-file hook run shared the laptop with other development work (dependency installs and test runs), so
treat it as an upper bound; the 1,000-file runs had the machine to themselves.

On Windows the boundary hooks miss the budget, and process start-up is the cost. PostToolUse starts Node and writes
one row but runs no git, and it already takes p50 106 ms on the laptop against 45.5 ms on the runner. A boundary
event adds a snapshot, which runs four git processes: p50 278 ms on Windows at 1,000 files against 13.7 ms on
Linux. Work already done to get here: the snapshot reuses the user's index (at 50,000 files, p95 6.7 times faster
than rebuilding it on Windows and 3.5 times on Linux), the repository root and `HEAD` are read without git, and the
hook loads neither the CLI nor the check runner. The agent is not blocked for longer than
this: checks run later in a detached worker. The remaining options are git's untracked cache and fsmonitor for the
temporary index (capture design §15, step 0).

## Transcript ingest

Claude Code transcript reading (`readClaudeTranscript`, [capture design §6](../docs/designs/capture.md#6-claude-code-transcript-reader))
on a generated 50.0 MB transcript: 48,405 lines, 11,525 responses split over three lines each, a tool result of up to
2 KB per response, and a prompt every fifth response. The generator is `test/fixtures/capture/generate.ts` with a fixed
seed, and every run checks that the reader's output token total equals the generator's. Two warm-up reads, then 10
timed reads with `process.hrtime`. The budget is a floor, so the slowest read decides.

**Windows, the laptop above** (Node 24.24.0, power scheme "Balanced";
[`results/win32-local/ingest.json`](results/win32-local/ingest.json)):

| Benchmark | Budget | Result | Status |
|---|---|---|---|
| Transcript ingest, 50 MB, 10 reads | ≥ 20 MB/s single core | slowest 281.9 MB/s, median 335.6 MB/s (147 ms per read) | met |

Real transcripts also hold lines the reader does not use (`api-request` records with whole request bodies, file
history snapshots). They are parsed and skipped like any other line, at about the same cost per byte.
