---
title: Benchmarks
description: Measured latencies for scoring, the dashboard API, bisection, snapshots, agent hooks and transcript reading, with raw samples and how to reproduce them.
order: 6
---

Each benchmark writes a JSON file with every raw sample, the summary, the time of the run and the machine it ran on.
The files are committed under
[`bench/results/`](https://github.com/anonymousz77/AgentLens/tree/main/bench/results), so every number on this page
can be recomputed. A missed budget is reported as missed; budgets are never relaxed to make a result pass.

## Results

Measured on one laptop: Windows 11, Intel Core i7-13620H (16 logical cores), 15.6 GiB RAM, Node 22.16.0, Git 2.55.0,
power scheme "Silent". These are not CI numbers, and other machines will differ.

| Benchmark | Budget | Result | Status |
|---|---|---|---|
| `computeScore` + `detectRegressions`, 1 MiB patch, 10,000 runs | p95 ≤ 2 ms | p50 0.31 ms, p95 0.50 ms, p99 0.74 ms | met |
| `GET /api/sessions`, first page, 10,000 sessions | p95 ≤ 50 ms | p50 4.5 ms, p95 6.9 ms | met |
| `GET /api/sessions?limit=200` | p95 ≤ 50 ms | p50 5.2 ms, p95 9.7 ms | met |
| Sorted by regressions, filtered, offset 3,000 | p95 ≤ 50 ms | p50 19.7 ms, p95 25.7 ms | met |
| `GET /api/sessions/:id` | none | p50 2.0 ms, p95 4.6 ms | — |
| `GET /api/stats` (1.2 MiB body) | none | p50 57 ms, p95 77 ms | — |
| Bisection, 1,000 commits, 5 positions | ≤ 11 probes | 9–10 probes, correct every time, 22–25 s each | met |

The first bisection position took 42.8 s (4.3 s per probe) because a unit-test run overlapped it on the same
machine. It is kept in the results.

The session list did not always meet its budget. The first measurement, before the list was paginated in SQL, was a
p95 of 207 ms; building it from three set-based queries brought that to 81 ms, and pagination to 6.9 ms. Both earlier
result files are kept next to the current one.

### Session capture

`skry hook` is timed as an agent runs it: a new process of the built CLI, the event JSON on stdin, exit. Session
boundaries also write a git snapshot of the working tree.

| Benchmark | Budget | Linux runner (`ubuntu-latest`, 4 vCPUs) | Windows laptop |
|---|---|---|---|
| Hook, PostToolUse (recorded only), 1,000 files, 50 runs | p95 ≤ 250 ms | p95 63.9 ms, met | p95 154.5 ms, met |
| Hook, SessionStart (snapshot + session row) | p95 ≤ 250 ms | p95 143.4 ms, met | p95 473.8 ms, **missed** |
| Hook, SessionEnd | p95 ≤ 250 ms | p95 104.5 ms, met | p95 437.4 ms, **missed** |
| Snapshot, 50,000 files | — | p95 117.9 ms | p95 457 ms |
| Claude Code transcript reading, generated 50 MB, 10 reads | ≥ 20 MB/s | — | slowest 281.9 MB/s, median 335.6 MB/s, met |

On Windows, starting Node and git processes costs several times more than on Linux, and a boundary event runs four
git processes. Checks never run inside the hook: a detached worker runs them afterwards, so the agent waits only for
the times above. Linux numbers come from workflow run
[50248343564](https://github.com/anonymousz77/AgentLens/actions/runs/50248343564); every raw sample is in
`bench/results/linux-ci/` and `bench/results/win32-local/`.

## What each benchmark does

- **scoring.** One session that regresses tests, coverage, types and lint, scored against a generated 1 MiB diff over
  many files, so every branch of both functions runs. 500 warm-up runs, then 10,000 timed with `process.hrtime`.
  The input comes from a seeded generator.
- **api.** 10,000 sessions with diffs, six checks each and regressions on about 30% of them, written to a real
  database (19.4 MiB). Each request goes through the dashboard's API handler on a real HTTP server and is timed until
  the last byte arrives.
- **bisect.** A 1,001-commit repository built with `git fast-import`, where one commit breaks a vitest test. The real
  bisection code runs with real commit enumeration and real check runs: each probe creates a detached worktree, links
  dependencies, runs vitest through Skry's check pipeline and removes the worktree. The check cache is off.
- **ingest.** A generated 50 MB Claude Code transcript (48,405 lines, 11,525 responses split over several lines each,
  tool results up to 2 KB) read by the transcript reader: two warm-up reads, then 10 timed reads. Each read must
  report the generator's exact output token total. The budget is a floor, so the slowest read decides. Measured on the
  laptop with Node 24.24.0 and the "Balanced" power scheme.

## Reproduce

From a clone of the repository:

```sh
npm ci
npm run bench            # all six
npm run bench:scoring
npm run bench:api
npm run bench:bisect
npm run bench:snapshot
npm run bench:hook
npm run bench:ingest
```

| Variable | Effect |
|---|---|
| `SKRY_BENCH_LABEL` | Results folder name. Default `<platform>-local`, or `<platform>-ci` in CI |
| `SKRY_BENCH_TMP` | Where generated repositories and databases go. Default: the OS temp directory |
| `SKRY_BENCH_ITER` | Iterations for scoring. Default 10,000 |
| `SKRY_BENCH_SESSIONS`, `SKRY_BENCH_REQUESTS` | Size of the API run. Defaults 10,000 and 100 |
| `SKRY_BENCH_COMMITS`, `SKRY_BENCH_POSITIONS` | Size of the bisect run. Defaults 1,000 commits at positions 1, 250, 500, 777 and 1000 |
| `SKRY_BENCH_INGEST_BYTES`, `SKRY_BENCH_INGEST_RUNS` | Size of the ingest run. Defaults 50 MB and 10 timed reads |

A weekly workflow runs the same commands on `ubuntu-latest` and uploads the JSON files as an artifact. It does not
fail on a missed budget, because shared runners are too noisy to gate on.
