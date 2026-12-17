---
title: CLI reference
description: Every Skry command and flag, as reported by the CLI's own help.
order: 3
---

Run `skry <command> --help` for the same information in the terminal. Global options: `-v, --version`, and
`--no-cache`, which re-runs every check instead of reusing cached results (also `SKRY_NO_CACHE=1`).

## Setup

### `skry init`

Initialise Skry in the current repository: creates `.skry/` with the SQLite database, `config.json` and a
`.gitignore` that tracks only the config. Any Skry command moves an existing AgentLens `.agentlens/` directory to
`.skry/`, keeping its history.

| Option | Effect |
|---|---|
| `-f, --force` | Reset the config to defaults. Session data is kept. |

### `skry adapter <tool>`

Print an integration recipe for a supported agent: `aider` or `claude-code`.

## Recording sessions

### `skry run [options] -- <command…>`

Wrap a command-line agent: take the baseline, run the command, and finalise the session when it exits.

| Option | Effect |
|---|---|
| `--agent <name>` | Agent name, for example `aider` or `claude-code` |
| `--task <description>` | What the agent was asked to do |
| `--tokens-in <n>`, `--tokens-out <n>` | Actual token counts, overriding the diff-based cost estimate |

### `skry watch`

Watch the repository and record a session whenever files change, closing it after a quiet period.

| Option | Effect |
|---|---|
| `--agent <name>` | Agent name recorded on each session |
| `--quiet <seconds>` | Quiet period before a session closes. Default 45, or `SKRY_WATCH_QUIET` |

### `skry session start` and `skry session end`

Mark session boundaries by hand. `start` snapshots the repository and runs the baseline checks; `end` snapshots
again, computes the diff and scores the session.

| Command | Option | Effect |
|---|---|---|
| `start` | `--agent <name>` | Agent name |
| `start` | `--task <description>` | Task description |
| `start` | `--notes <text>` | Free-form notes |
| `end` | `--tokens-in <n>`, `--tokens-out <n>` | Actual token counts |

## Inspecting results

### `skry check`

Detect and run the project's checks once, without recording a session. Use it to confirm detection.

### `skry score [session-id]`

Recompute and print the score, breakdown and regressions for a session (default: the latest). `--json` prints
machine-readable output.

### `skry sessions`

List every recorded session. `--json` for machine-readable output.

### `skry stats`

Aggregate statistics across all sessions. `--json` for machine-readable output.

### `skry compare`

Compare agents across recorded sessions.

| Option | Effect |
|---|---|
| `--agent <name>` | First agent of a pairwise comparison |
| `--vs <name>` | Second agent |
| `--metric <m>` | `score` (default) or `cost` |
| `--json` | Structured output |

### `skry dashboard`

Serve the local web dashboard.

| Option | Effect |
|---|---|
| `-p, --port <number>` | Port. Default 4319, or `SKRY_DASHBOARD_PORT` |
| `--demo` | Show 36 synthetic sessions instead of the database |

## Finding causes

### `skry bisect <session-id>`

Binary-search the commits inside a session for the first one that introduced a check regression. Each probe runs
the check in a detached worktree, so the working tree is not touched.

| Option | Effect |
|---|---|
| `--check <name>` | `test`, `type` or `lint`. Default: chosen by severity |
| `--retries <n>` | Re-runs per commit to guard against flaky checks. Default 1 |
| `--json` | Machine-readable output |

### `skry judge [session-id]`

Ask a language model for qualitative scores on a session's diff. Separate from, and never mixed into, the
deterministic score. Off unless a provider is configured.

| Option | Effect |
|---|---|
| `--task <description>` | Enables the task-match dimension |

`skry judge calibrate` measures the judge against hand-labelled fixtures, offline with a mock provider when none is
configured.

## CI

### `skry ci`

Score the current pull request or commit and gate the build. See [CI](/docs/ci/).

| Option | Effect |
|---|---|
| `--base <ref>` | Base ref for delta mode. Default: `GITHUB_BASE_REF` |
| `--min-score <n>` | Minimum passing score. Default 70 |
| `--comment` | Post or update a sticky pull request comment. Needs `GITHUB_TOKEN` |
| `--no-fail` | Always exit 0 (report only) |
| `--json` | Machine-readable output |
| `--working-tree-config` | Use the uncommitted `.skry/config.json`. Local runs only; refused in CI |

### `skry ci init`

Write a starter `.github/workflows/skry.yml` and the pinned tool manifest. `-f, --force` overwrites an existing
workflow.
