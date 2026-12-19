---
title: Architecture
description: The components of Skry, the data each one keeps, and the decisions that shaped them.
order: 5
---

Skry is a single Node.js command-line program. It has no server to run and no account to create: the CLI records
sessions into a SQLite file in the repository, and the dashboard is a static web app the CLI serves from the same
process.

```
agent session ──▶ skry CLI ──▶ snapshot (git) ──▶ checks (your tools) ──▶ score
                     │                                                    │
                     └──────────────▶ .skry/skry.db ◀─────────────────────┘
                                          │
                              skry dashboard (HTTP + /api) ──▶ browser
```

## Session capture

A session is the interval between a **baseline** and a **finalize**. At each end, Skry writes the working tree,
including untracked files that are not ignored, as a commit object using a temporary index file
(`GIT_INDEX_FILE`). The commit has no ref, so it never appears in your branches and `git gc` reclaims it. Your real
index, branch and stash are never touched. The session's diff is `git diff` between the two snapshot commits.

Boundaries come from `skry run` (the wrapped command's lifetime), `skry watch` (file activity with a quiet period) or
`skry session start` and `end`.

## Check engine

Checks are detected from the project: `vitest` or `jest` (or an `npm test` script, for example one that runs `node --test`), `tsc --noEmit` when a `tsconfig.json` exists, `eslint`;
`pytest`, `mypy` and `ruff check` for Python. Each command is an argument array run without a shell.

- **Concurrency and limits.** A task pool runs the checks concurrently (by default `min(3, cpus − 1)`), each with a
  timeout (300 s by default), an output cap that keeps the tail where summaries live, and cancellation that ends the
  whole process tree.
- **Environment policy.** Child processes inherit a closed allow-list of variables: paths, locale, `CI` and
  toolchain settings. Names and values that look like credentials are removed even when allowed.
- **Parsers.** Each tool's output is parsed into passed, failed and total counts, plus coverage when the runner
  reports it. Vitest, Jest and `node --test` summaries are read by one JavaScript test parser; skipped and todo tests
  are not counted. Output that no parser recognises is stored as *unrecognised*, never as zero tests: scoring treats
  it as missing data, and the CLI, CI report and dashboard say so. A failing final run with unrecognised output
  counts as no results, which after a clean baseline is a build break.
- **Cache.** Results are cached by a hash of the tree, the command, the toolchain and the environment, in the user's
  cache directory rather than the checkout. Chained sessions and bisect revisits reuse results; CI never does.

## Scoring

`computeScore` and `detectRegressions` are pure functions of the two sets of check results and the diff. They have
no I/O, which is why the home page can run them in the browser. See [How scoring works](/docs/scoring/).

## Storage

`.skry/skry.db` uses Node's built-in `node:sqlite`, so there is no native module to compile. Tables: `sessions`,
`diffs`, `checks` (one row per check kind and phase), `regressions` and `judge_scores`, with migrations applied on
open. `.skry/config.json` holds the weights and is the only file in `.skry/` that git tracks.

## Dashboard

A React single-page app built with Vite. `skry dashboard` serves it with a small JSON API over the database: a
paginated, sortable and filterable session list, session detail with checks, diff and regressions, and aggregate
statistics. In demo mode the API is replaced by 36 generated sessions; the [online demo](/app/) is the same build.

## Bisection

`skry bisect` lists the commits between a session's baseline and final snapshots and binary-searches them. Each probe
creates a detached worktree of the commit, links the project's dependencies into it, runs one check kind and removes
the worktree. `--retries` re-runs a probe to guard against flaky tests.

## Decision records

Each significant choice has an architecture decision record with its context, the alternatives considered and the
consequences. They are in [`docs/adr`](https://github.com/anonymousz77/AgentLens/tree/main/docs/adr), and the
system design is in [`docs/DESIGN.md`](https://github.com/anonymousz77/AgentLens/blob/main/docs/DESIGN.md).
