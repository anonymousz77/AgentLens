---
title: Skry documentation
description: Install Skry, record agent sessions, read the score, and gate pull requests on it.
order: 0
---

Skry measures whether a coding-agent session left your repository better or worse. It snapshots the working tree
before and after the session, runs the project's own tests, type checker and linter on both snapshots, and turns
the difference into a score from 0 to 100 with an itemised breakdown. Everything runs locally and is stored in a
SQLite file inside the repository's `.skry/` directory.

## Where to start

- [Quickstart](/docs/quickstart/): build the CLI, record a first session and open the dashboard.
- [Recording sessions](/docs/capture/): hooks that record each agent session, and where token counts and costs come from.
- [How scoring works](/docs/scoring/): every rule and default weight, and how regressions are attributed.
- [CLI reference](/docs/cli/): each command and flag, taken from the CLI's own help output.
- [CI](/docs/ci/): score pull requests, post a comment and fail the build below a threshold.
- [Skry Cloud](/docs/cloud/): optional team mode; push session summaries, never code, to an API you host.
- [Architecture](/docs/architecture/): the components, the data they keep and the decisions behind them.
- [Benchmarks](/docs/benchmarks/): measured latencies with the raw samples and how to reproduce them.

## Status

Skry is not yet published to npm; build it from source as the quickstart shows. Everything these pages describe,
including hook-based session capture and token and cost capture, is in the current source.
