---
title: CI
description: Score every pull request, post one comment that stays current, and fail the build below a threshold.
order: 4
---

## Set it up

```sh
skry ci init
```

This writes three files to commit:

- `.github/workflows/skry.yml`, which runs on pull requests to `main` or `master`;
- `.github/skry/package.json` and `.github/skry/package-lock.json`, which pin the exact Skry release CI installs,
  with its integrity hash.

The workflow installs Skry with `npm ci` from that lockfile, with install scripts disabled, instead of `npx`. A later
publish to the registry cannot change what your CI runs until you update the lockfile yourself.

**Until Skry is released on npm, `skry ci init` cannot lock a version and stops without writing anything.** It fails
closed on purpose: a workflow without a pinned, hashed install would run whatever the registry served. The `skry ci`
command itself works today from a source build.

`skry ci init` detects how the project installs dependencies (npm, pnpm, Yarn or Python) and adds the matching
install step.

## What a run does

In **delta mode** (the default on a pull request, where `GITHUB_BASE_REF` is set) Skry checks out the base commit in
a temporary worktree, runs the checks there and on the pull request checkout, and scores the difference exactly like a
local session. If the base cannot be resolved or its checks produce nothing, it falls back to **clean mode**, which
compares against an ideal baseline (every test passing, no type or lint errors), and the report says why.

With `--comment` it posts a pull request comment headed **Skry CI Report** with the verdict, the score, the score
breakdown and a regression table. Later runs edit the same comment rather than adding new ones.

## The gate

The job passes when the score is at or above the minimum (70 by default) and there are no critical regressions.
Otherwise it exits 1. `--no-fail` turns the gate off and always exits 0, which is useful while you calibrate the
weights on a real project.

```sh
skry ci --min-score 80              # stricter gate
skry ci --base main --comment       # explicit base ref, sticky comment
skry ci --no-fail                   # report only
```

## Trust model

A pull request should not be able to grade itself, so in CI:

- Scoring weights and `min_score` are read from the **committed** `.skry/config.json` of the base commit. Editing that
  file in the pull request has no effect until it merges. `--working-tree-config` is refused when `CI` is set.
- Checks run with a filtered environment: only allow-listed variables reach test code, and values that look like
  tokens or keys are dropped even then. The workflow passes `GITHUB_TOKEN` to Skry for the comment; it is not passed
  on to the checks.
- Flags such as `--min-score` and `--no-fail` live in the workflow file, which a `pull_request` build reads from the
  pull request itself. Protect `.github/workflows/` with code owners or required review.

The full threat model is in [SECURITY.md](https://github.com/anonymousz77/AgentLens/blob/main/SECURITY.md).
