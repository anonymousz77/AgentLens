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
