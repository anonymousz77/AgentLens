---
title: Recording sessions
description: How Skry records agent sessions through hooks, reads tokens and tool calls from the agent's own records, and labels where every cost comes from.
order: 3.5
---

Skry scores a session by checking the repository at its start and at its end. It also records what the session
cost: tokens, cost, the model and the tool calls. This page covers where those numbers come from. Skry never stores
prompts, assistant messages, tool inputs or tool output; it keeps counts, names, durations and costs.

## Hooks

`skry hooks install` connects Claude Code (or Cursor) to Skry. From then on, every agent session in the repository
is recorded without you typing anything:

```sh
skry init
skry hooks install                    # Claude Code, this repository on this machine
skry hooks install --granularity turn # one Skry session per prompt instead
```

When a session starts, the hook snapshots the working tree and returns at once. When it ends, the hook snapshots
again and starts a background worker that checks both snapshots in temporary worktrees, scores the session and reads
its usage. Hooks never write to the agent's output and always exit 0, so a problem in Skry never interrupts the agent.
The [CLI reference](/docs/cli/) lists every option, including the `project` and `user` scopes.

### Cursor

`skry hooks install --agent cursor` installs the same session hooks in `.cursor/hooks.json`, plus Cursor's
`postToolUse` and `postToolUseFailure` hooks. Each tool call Cursor makes is added to the open session as it happens:
the tool's name, how long it took and whether it failed (a call you interrupt counts, but not as a failure). Cursor
does not report tokens or cost through its hooks, so a Cursor session's cost shows as "not reported by Cursor"
instead of an estimate. Skry reads only the tool's name and timing, never its input or output.

## Claude Code transcripts

Claude Code writes a transcript of every session, and Skry reads it after the session ends:

- **Where.** Only files under `~/.claude/projects` (or `$CLAUDE_CONFIG_DIR/projects`), including the transcripts of
  subagents. A path that resolves anywhere else is ignored.
- **When.** Claude Code can still be writing when the session ends, so the worker waits until the transcript has not
  changed for half a second (at most five seconds) before reading it.
- **What.** Input, output, cache-read and cache-write tokens of every API response in the session's time span, the
  model of each response, and every tool call with its result: how often each tool ran, how often it failed, and how
  long it took. One response is spread over several lines that repeat its usage; Skry counts it once. The session's
  model is the one that produced the most output tokens.
- **Only structure.** Skry reads the type, id, name and error flag of each content block, never its text.

The reader keeps statistics for every file: lines read, lines it could not parse, lines over 8 MiB (skipped), lines
outside the session, and line types it does not use. `skry doctor` shows them. If more than half the lines cannot be
parsed, which is what a change in Claude Code's format would look like, the reader reports a parse failure instead of
partial numbers.

## Claude Code's own cost

The transcript has tokens but no cost, so Skry prices it. To record the cost Claude Code itself reports, run a local
receiver for its OpenTelemetry export:

```sh
skry hooks install --otel   # once: points Claude Code's telemetry at Skry
skry otel serve             # while you work; Ctrl+C to stop
```

`--otel` writes five variables into the `env` block of your Claude Code user settings
(`~/.claude/settings.json`, or `$CLAUDE_CONFIG_DIR/settings.json`). Claude Code ignores telemetry variables in a
repository's own settings files, so they cannot go there, and they apply to every Claude Code session on the
machine. While `skry otel serve` is not running, Claude Code's exports fail quietly. Skry refuses to change anything
if telemetry is already configured in your environment or any settings file, so it never redirects a setup someone
else made. `skry hooks uninstall --otel` removes exactly what it wrote.

The receiver listens on `127.0.0.1:14318` only and accepts OTLP/HTTP with JSON bodies. It refuses requests addressed
to any other host name or sent from a web page. It keeps, per Claude Code session, each API request's model, tokens,
cost and request id and each tool call's name, result and duration, for 30 days; everything else, including prompts
and tool input, is dropped. A session's reported cost is used only when the receiver saw every request the
transcript lists, so a session that started before `skry otel serve` falls back to the priced transcript.

## Codex, Gemini CLI and Aider

These agents have no hooks Skry can use, so wrap them with `skry run` and name the agent:

```sh
skry run --agent codex  -- codex exec "fix the failing test"
skry run --agent gemini -- gemini --prompt "fix the failing test"
skry run --agent aider  -- aider --message "fix the failing test"
```

Before the command starts, Skry notes which of the agent's files exist and how long they are. When it exits, Skry reads
only what the run added:

| Agent | Where Skry reads | What it records |
|---|---|---|
| Codex CLI | Rollouts under `$CODEX_HOME/sessions` (default `~/.codex/sessions`) whose working directory is inside the repository | Tokens per response (cached input apart), model, tool-call counts. Codex records no tool results or durations, and no cost |
| Gemini CLI | This project's chats under `~/.gemini/tmp/<project>/chats` | Tokens per reply (cached input apart, thinking counted as output), model, tool calls and failed tool calls. No cost |
| Aider | `.aider.chat.history.md` (or `--chat-history-file`) | Aider's own cost per reply, which becomes the session's `reported` cost, and its token counts, which Aider prints rounded (`1.2k`) |

A resumed Codex session's earlier turns are not counted again, and a Gemini chat is replayed the way Gemini CLI loads
it, so a rewound exchange does not count. Aider's history and its other files (`.aider.input.history`, the tag caches)
are left out of the session's diff. Codex and Gemini CLI report no cost, so their sessions show the cost as not
reported, with the token counts, rather than a diff estimate.

For a session recorded another way, attach the agent's usage afterwards:

```sh
skry ingest aider --session 1a2b3c4d --dry-run   # list the runs in the history and their times
skry ingest aider --session 1a2b3c4d --agent-session "aider 2026-12-18 10:00:00"
skry ingest codex --session 1a2b3c4d ~/.codex/sessions/2026/12/18/rollout-2026-12-18T10-00-00-….jsonl
```

## Cost sources

Every session's cost carries a label saying where it came from. The dashboard shows it next to the cost, and
`skry doctor` and the terminal output use the same words. Skry picks the first rule that applies:

| Label | Where the cost comes from |
|---|---|
| `reported` | The agent's own figure: Claude Code's cost per request received over OpenTelemetry, when it covers every request of the session, or Aider's session cost |
| `priced` | Transcript tokens priced at Anthropic's published per-model rates |
| `manual` | Token counts you passed to `skry session end` or `skry run` with `--tokens-in` and `--tokens-out` |
| `not reported` | An agent session whose records give no cost Skry can trust (for Cursor: "not reported by Cursor") |
| `estimated` | Only for sessions no agent reader identified (manual sessions, `skry watch`, `skry run` without a known agent): an estimate from the size of the diff |

Pricing follows the published Claude price list: input, 5-minute and 1-hour cache writes, cache reads and output per
model, Claude Haiku 5.5's higher rates for prompts over 100,000 tokens, fast mode and the 1.1x multiplier for US-only
inference. The table records the date it was taken. A model or pricing option the table does not list gives no
cost rather than a guess, and the label says so.

Token counts come from the transcript first, because it lists every response. A session's token total is the sum of
its input, output, cache-read and cache-write tokens.

## Checking on capture

```sh
skry hooks status   # where the hooks are installed and whether they will run
skry doctor         # last hook events, failed captures, parse statistics
```

A session whose worker failed three times is marked `capture-failed` and set aside, so it never blocks the sessions
after it. Sessions whose tests found nothing to run in a worktree (often because they need a gitignored `.env` file)
are listed by `skry doctor` with a pointer to `skry watch`, which checks the live tree instead.
