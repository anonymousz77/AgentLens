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

Print an integration recipe for a supported agent: `aider`, `codex` or `gemini` (wrapped with `skry run --agent`, with
the matching `skry ingest` command), or `claude-code` (which points to `skry hooks install`).

## Agent hooks

### `skry hooks install`

Install Skry's hooks so every session of the agent in this repository is recorded and scored. Install is
idempotent: Skry owns only the hook entries whose command runs `skry hook`, replaces those, and keeps the file's
indentation, key order and line endings. A settings file that is not valid JSON is left untouched.

| Option | Effect |
|---|---|
| `--agent <agent>` | `claude-code` (default) or `cursor` (session hooks plus `postToolUse`/`postToolUseFailure`, which count the session's tool calls) |
| `--scope <scope>` | `local`: `.claude/settings.local.json`, this repository on this machine (default for Claude Code, and added to `.git/info/exclude`). `project`: the committed settings file. `user`: your user settings, active only in repositories you enrol |
| `--granularity <mode>` | `session` (default): one Skry session per agent session. `turn`: one per prompt; a turn that changed nothing is discarded |
| `--replace-legacy` | Remove the older `skry session end` hook from earlier recipes |
| `--otel` | Also send Claude Code's telemetry to `skry otel serve`, for Claude Code's own cost. Written to your user settings, because Claude Code ignores telemetry variables in project and local settings. Refused if telemetry is already configured anywhere Claude Code reads it |
| `--otel-port <port>` | Port of `skry otel serve` for `--otel`. Default 14318 |
| `--json` | Machine-readable output |

Claude Code's settings honour `CLAUDE_CONFIG_DIR` for the user scope. Hooks never write to the agent's output and
always exit 0; errors go to `.skry/logs/hooks.log` as codes, never as prompt or file content.

### `skry hooks uninstall`

Remove Skry's entries from one scope (`--agent`, `--scope`, `--json`). Install followed by uninstall returns the
settings file to its original bytes. A settings file that did not exist until `install` created it is deleted once
nothing else is left in it; a file you created is never deleted. With `--otel`, also remove the telemetry variables `install --otel` wrote, as
long as they still hold Skry's values.

### `skry hooks status`

Show, per agent and scope, whether Skry's hooks are installed, whether this repository is enrolled for user-scope
hooks, and the granularity.

### `skry hooks unenrol`

Stop user-scope hooks from recording in this repository.

### `skry otel serve`

Receive Claude Code's OpenTelemetry events and metrics on `127.0.0.1`, in the foreground until Ctrl+C. Only
OTLP/HTTP with JSON bodies is accepted. Skry keeps each request's model, tokens, cost and request id and each tool
call's name, result and duration, keyed by Claude Code's session id, in a per-user store for 30 days; prompts, tool
input and every other attribute are dropped. If Claude Code is not set up to export here, the command prints the
settings block to add. See [Recording sessions](/docs/capture/#claude-codes-own-cost).

| Option | Effect |
|---|---|
| `--port <port>` | Port to listen on. Default 14318 |

### `skry doctor`

Show how session capture is doing in this repository: the last hook event per agent, the worker queue, sessions
whose capture failed (`capture-failed`, after three attempts), sessions whose checks could not run in a worktree,
the parse statistics of the agents' records for the latest sessions (lines read, malformed, oversize, outside the
session, line types not used), what `skry otel serve` has received on this machine, and the last lines of
`.skry/logs/hooks.log`. A reader that could not parse more than
half of a file says so here instead of reporting partial numbers. See [Recording sessions](/docs/capture/).

| Option | Effect |
|---|---|
| `--json` | Machine-readable output |

## Recording sessions

### `skry run [options] -- <command…>`

Wrap a command-line agent: take the baseline, run the command, and finalise the session when it exits. The command
is started directly, without a shell, so each argument reaches the agent exactly as typed:
`skry run --agent codex -- codex exec "fix the failing test"` gives Codex one prompt argument, and characters such as
`&`, `|` or `$` are not interpreted. Windows `.cmd` launchers (`npx`, `codex`, `claude`) are resolved for you.
They run through `cmd.exe`, which cannot pass an argument with a line break, so a multi-line prompt is refused: save it
to a file and pass it with the agent's own prompt-file option. When the command cannot be started at all, the session
is ended without a score (`ended_reason` `spawn-failed`) and `skry run` exits with code 1.

| Option | Effect |
|---|---|
| `--agent <name>` | Agent name, for example `aider` or `claude-code`. With `codex`, `gemini` or `aider`, Skry reads the run's tokens, model and tool calls from the agent's own records ([Recording sessions](/docs/capture/#codex-gemini-cli-and-aider)) |
| `--task <description>` | What the agent was asked to do |
| `--tokens-in <n>`, `--tokens-out <n>` | Token counts you know, used when no agent record gives a cost (cost source `manual`) |

### `skry ingest <agent> --session <id> [file]`

Attach a Codex, Gemini CLI or Aider session's usage to a Skry session that was recorded without
`skry run --agent` (for example with `skry session start`/`end`). `<agent>` is `codex`, `gemini` or `aider`. Without
`[file]`, Skry looks in the agent's usual place for this repository: Codex rollouts whose working directory is inside
it, this project's Gemini CLI chats, or `.aider.chat.history.md`. Nothing is attached by time overlap: if more than one
agent session is found, Skry lists them and you pick one. Attaching again replaces the earlier usage from that agent.

| Option | Effect |
|---|---|
| `--session <id>` | The Skry session, by id or a unique prefix such as `1a2b3c4d` |
| `--agent-session <id>` | Which agent session to attach when several are found (a Codex or Gemini session id, or `aider <start time>`) |
| `--dry-run` | List the agent sessions found, with their time spans, and what the cost would become; write nothing |
| `--json` | Machine-readable output |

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
| `end` | `--tokens-in <n>`, `--tokens-out <n>` | Token counts you know (cost source `manual`) |

## Inspecting results

### `skry check`

Detect and run the project's checks once, without recording a session. Use it to confirm detection.

### `skry score [session-id]`

Recompute and print the score, breakdown and regressions for a session (default: the latest). `--json` prints
machine-readable output.

Wherever a command takes a session id (`score`, `bisect`, `judge`, `ingest --session`), the full id or a unique
prefix of at least 4 characters works, such as the 8 characters `skry sessions` shows. A prefix that matches more
than one session is an error that lists the matches.

### `skry sessions`

List every recorded session, with times in local time. `--json` for machine-readable output (ISO 8601, UTC).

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

## Team mode

### `skry push`

Send summaries of ended sessions to a [Skry Cloud](/docs/cloud/) deployment: scores, check counts, diff statistics,
effort and regression descriptions. Never source, diffs, check output, file paths or commit SHAs. The endpoint and
key come from `SKRY_CLOUD_URL` and `SKRY_CLOUD_KEY` or the user config file, never from the repository. Only
sessions that are new or changed since the last push to that endpoint are sent, in batches of at most 50. Exits 1
if a batch failed or the server rejected a session.

| Option | Effect |
|---|---|
| `--dry-run` | Print the exact JSON that would be sent, one body per batch; send nothing |
| `--all` | Send every ended session again, ignoring what was already pushed |
| `--limit <n>` | Send at most n sessions (oldest first) |
| `--json` | Machine-readable report |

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
