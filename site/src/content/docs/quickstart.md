---
title: Quickstart
description: Build Skry from source, record a scored session, and open the local dashboard.
order: 1
---

## Requirements

- Node.js 22.13 or newer (Skry uses the built-in `node:sqlite` module).
- Git, and a project that is a git repository.
- The project's own checks installed: for example `vitest`, `jest` or `node --test` (through `npm test`), `typescript`, `eslint`; or `pytest`, `mypy`
  and `ruff` for Python. Skry runs what the project already has and skips what it does not.

## Install from source

The `skry` package is not on npm yet. Until it is, build and link it:

```sh
git clone https://github.com/anonymousz77/AgentLens.git skry
cd skry
npm ci
npm run build      # CLI bundle and the dashboard
npm link           # puts `skry` on your PATH
skry --version
```

## Try it without a repository

The dashboard has a demo mode with 36 synthetic sessions, scored by the same engine:

```sh
skry dashboard --demo
```

Open `http://localhost:4319`. Nothing is read from or written to a database in demo mode. The same demo runs
[in the browser](/app/).

## Record a session

In the repository you want to measure:

```sh
skry init          # creates .skry/ with the database and config.json
skry check         # shows which checks were detected and their results
```

Then pick how sessions start and end.

**Let the agent's hooks do it (Claude Code, Cursor).** Skry snapshots the repository when each agent session starts
and ends, and scores it in the background, so the agent never waits for your checks:

```sh
skry hooks install                        # Claude Code, this repository on this machine
skry hooks install --granularity turn     # one Skry session per prompt instead of per agent session
skry hooks install --agent cursor --scope project
skry hooks status                         # where hooks are installed and whether they will run
```

`skry hooks uninstall` removes exactly what install added and leaves the rest of the settings file as it was.

**Wrap the agent's command.** Skry takes the baseline, runs the command, and scores the result when it exits:

```sh
skry run --agent aider --task "Paginate GET /orders" -- aider --yes-always
```

**Watch the files.** A session starts at the first file change and ends after a quiet period (45 seconds by
default), which suits editors and agents that do not exit:

```sh
skry watch --agent cursor
```

**Mark the boundaries yourself:**

```sh
skry session start --agent claude-code --task "Add a refresh grace window"
# … the agent works …
skry session end
```

`skry adapter aider` prints a ready-made recipe for Aider.

## Read the result

```sh
skry score          # latest session: score, breakdown and regressions
skry sessions       # every recorded session
skry dashboard      # the local web UI on http://localhost:4319
```

If a session's score dropped and it contains several commits, find the one that broke the check:

```sh
skry bisect <session-id> --check test
```

## Commit the config

`skry init` writes `.skry/.gitignore` so that only `.skry/config.json` is tracked. Commit it: in CI, Skry reads
its weights and threshold from the committed config of the base commit, never from the pull request. See
[CI](/docs/ci/).
