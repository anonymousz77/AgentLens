# Design: Session capture (hooks, transcripts, OTLP, adapters)

- Status: Accepted
- Date: 2026-12-17 (revision 2.1; revision 1 of 2026-12-16 was reviewed and
  replaced, and revision 2 was re-audited)
- Parent: [DESIGN.md §5.2–§5.3](../DESIGN.md#52-session-lifecycle-and-git-capture-srcpipelinets-srcgit),
  [ADR-0004](../adr/0004-layered-session-capture.md). §13 lists the changes
  this design made to both; they landed with it.

## 1. Problem

Skry scores what an agent session did to a repository. Today it knows *when*
a session ran only if a person tells it (`skry session start/end`, `skry run`,
`skry watch`), and it knows *what the session cost* only if a person types the
token counts. Most agents record these facts themselves:

- Claude Code runs hooks at session and turn boundaries and writes a JSONL
  transcript with per-request token usage, the model and every tool call. It
  can also export OpenTelemetry events carrying its own cost per request.
- Codex CLI, Gemini CLI and Aider write session logs with token usage.
- Cursor runs hooks with session boundaries and tool timings but exposes no
  token counts.

This design turns those records into Skry sessions with real usage. It never
stores prompt text, and it adds at most 250 ms (p95) to an agent's session or
turn boundaries.

### Terms
- **Session lifecycle, checks, score, baseline, delta:** as in DESIGN §5.2
  and §5.5. A session is scored by running the repository's checks on its
  start state and its end state and comparing the two.
- **`s0`, `s1`:** git snapshot commits of the working tree (tracked and
  untracked, not ignored files) at the start and the end of a session, written
  without touching the user's index, HEAD or branches (DESIGN §5.2).
- **Hook session:** a Skry session opened and closed by an agent hook.
- **Reader:** code that turns one agent's records into an `AgentUsage`
  (DESIGN §5.3).

### Goals
1. `skry hooks install` connects Claude Code (or Cursor) to Skry, and
   `skry hooks uninstall` restores the settings file to what it was.
2. Hook sessions are scored from snapshots taken the moment the agent's
   session (or turn) starts and ends, with the agent's own session id kept.
3. Usage (tokens, cost, model, tool calls) comes from the best available
   source and records where it came from (`cost_source`).
4. Codex, Gemini and Aider sessions run through `skry run --agent <name>` get
   their usage attached automatically; Cursor sessions get boundaries and tool
   calls from its hooks.
5. Every reader has contract tests on generated fixtures that fail when a
   format drifts, and reports how much of a file it could not parse.

### Non-goals
- Capturing or storing prompts, assistant messages, tool inputs or outputs.
  Skry stores counts, names, durations and costs only.
- A background daemon the user did not start. Workers exit when their queue
  is empty; the OTLP receiver runs only while the user runs it.
- Estimating cost for agents that report no tokens (Cursor). Unknown stays
  `null`.
- Pricing non-Anthropic models. Codex and Gemini cost is `null` unless the log
  reports it; Aider reports its own.
- OTLP protobuf (§12).

## 2. Constraints

All agent behaviour below was checked against the current Claude Code hooks
and monitoring references and the Cursor hooks reference (December 2026).
Reader formats are checked again against each agent's documentation and
source when the reader is built (§15).

| Constraint | Source | Consequence |
|---|---|---|
| `SessionEnd` hooks get 1.5 s unless a hook sets its own `timeout` (the budget then rises to the highest one, up to 60 s) | Claude Code hooks reference | Skry's `SessionEnd` entry sets `timeout: 10`; its own work stays within the 250 ms budget |
| `UserPromptSubmit` input carries the prompt; `Stop` carries `last_assistant_message` and `session_crons[].prompt` | Claude Code hooks reference | Every hook copies an allow-list of fields and drops the parsed object before anything is logged or stored |
| `Stop` does not run when the user interrupts; API errors run `StopFailure` instead | Claude Code hooks reference | `turn` mode also ends turns at `StopFailure` and at the next `UserPromptSubmit` |
| `SessionStart` and `UserPromptSubmit` hook stdout is added to the model's context | Claude Code hooks reference | Hooks write nothing to stdout |
| Claude Code merges `env` from user, project and local settings | Claude Code settings reference | `--otel` checks all of them before writing (§7.1) |
| Cursor hook input contains `user_email`; `sessionStart`/`sessionEnd` are fire-and-forget; `hooks.json` is `{ "version": 1, "hooks": { "<event>": [{ "command": … }] } }` | Cursor hooks reference | Same allow-list rule; Skry never replies |
| Transcripts can lag behind `SessionEnd` | Claude Code behaviour | The worker waits for the file to stop growing (500 ms quiet, at most 5 s) before reading it |
| One API response spans several transcript lines repeating `message.id` and `usage` | Transcript format | Usage is de-duplicated by `message.id` |
| Real transcripts on a developer's machine are private | Project rules | Fixtures are generated by a committed script; no real data is committed |
| Hook p95 ≤ 250 ms | DESIGN §9 | A hook writes one snapshot and one transaction, starts a worker, and exits; it never runs checks, migrations or waits for the worker |

## 3. Overview

```
Claude Code ─hook stdin─▶ skry hook claude-code <Event> --scope S ─▶ snapshot s0|s1 + sessions rows ─▶ spawn worker
Cursor      ─hook stdin─▶ skry hook cursor <event> --scope S      ─▶ (same)                            │
                                                                                                       ▼
skry internal drain <repo>  (one per repository; exits when nothing is pending)
   ├─ checks on detached worktrees of s0 and s1 (the check cache answers for already-checked trees)
   ├─ score
   └─ readers ─▶ AgentUsage ─▶ agent_usage, tool_calls ─▶ resolveCost ─▶ sessions.cost_usd, cost_source
        Claude Code transcript (transcript_path from the hook)
        Claude Code OTLP rows   (per-user store, written by `skry otel serve`)
        Codex / Gemini / Aider  (files found by `skry run --agent X`)
```

Every source produces the `AgentUsage` record of DESIGN §5.3. A session can
have one `agent_usage` row per source and agent session; the session's cost
comes from the rule in §9.

## 4. Installing hooks (`skry hooks install | uninstall | status | unenrol`)

### 4.1 Scopes

| `--scope` | Claude Code file | Cursor file | Applies to |
|---|---|---|---|
| `local` (Claude Code default) | `<repo>/.claude/settings.local.json` | — | This repository on this machine |
| `project` | `<repo>/.claude/settings.json` | `<repo>/.cursor/hooks.json` | Everyone who clones the repository and has Skry installed |
| `user` | `$CLAUDE_CONFIG_DIR/settings.json`, else `~/.claude/settings.json` | `~/.cursor/hooks.json` | Every repository the user has enrolled |

Cursor has no per-machine repository file, so `--agent cursor` requires an
explicit `--scope project` or `--scope user`.

The scope is part of the installed command (`skry hook claude-code
SessionStart --scope user`), so a running hook knows where it came from. A
`user`-scope hook runs in every repository the agent opens, including a
fresh clone of someone else's project, and scoring runs that repository's
checks. It therefore acts only in repositories listed in the user's
enrolment file (`<Skry config dir>/enrolled.json`, keyed by the real path of
the repository's git common directory). `skry init` and `skry hooks install`
enrol the current repository; `skry hooks unenrol` and `skry hooks uninstall
--scope user` remove it. A `.skry/` directory inside a checkout never enrols
anything: a cloned repository can contain one. `local` and `project` hooks
act in their own repository when it is initialised; both are explicit,
per-repository choices, like `skry watch`.

### 4.2 Entries

Granularity (`--granularity`, stored as `hooks.granularity` in the
repository's `.skry/config.json`, default `session`):

| Granularity | One Skry session per | Starts at | Ends at |
|---|---|---|---|
| `session` | agent session | `SessionStart` | `SessionEnd` |
| `turn` | agent turn | `UserPromptSubmit` | `Stop`, `StopFailure`, the next `UserPromptSubmit` (an interrupted turn), or `SessionEnd` |

The same five Claude Code events are installed whatever the granularity; the
hook reads `hooks.granularity` when it runs, so one user-scope install serves
repositories with different settings. Events a mode does not use exit at
once.

Cursor gets `sessionStart`, `sessionEnd`, `postToolUse` and
`postToolUseFailure`; Cursor sessions are always `session` granularity.

The command is `skry hook …` when `skry` resolves on `PATH`. Otherwise it is
the quoted absolute path of the Node binary and of Skry's CLI entry; `install`
warns that an upgrade or an `npx` cache eviction will break it, and `status`
detects a command that no longer resolves.

`--otel` (Claude Code, `local` scope only) also sets the variables of §7.1 in
the same file's `env` block (§13 amends ADR-0004 for this).

### 4.3 Install is idempotent, uninstall is exact

- **Ownership.** An entry belongs to Skry when its command is a Skry
  invocation (`skry`, `skry.cmd` or Skry's absolute CLI path) followed by
  `hook claude-code` or `hook cursor`. Nothing else is modified or removed.
- **Install** removes Skry-owned entries, then adds the current ones, so
  running it twice gives the same file. A matcher group that held only Skry
  entries is replaced, never duplicated.
- **Uninstall** removes Skry-owned entries, then any matcher group, event
  array or `hooks` object that became empty *because of that removal*. What
  the user wrote, empty or not, stays.
- **Earlier recipe.** `skry adapter claude-code` used to print a `Stop` hook
  running `skry session end`. `install` and `status` detect that entry and
  say so; `install --replace-legacy` removes it.
- **Several scopes.** `status` warns when Skry hooks are installed in more
  than one scope for the same repository; each event then fires once per
  scope (§5.2 makes that harmless, but it is wasted work).
- **`env` keys** written by `--otel` are recorded, with their previous values
  or "absent", in `<Skry config dir>/hooks-state.json`, keyed by the settings
  file's real path. Uninstall restores a key only if it still holds the value
  Skry wrote; a key the user changed since is left alone and reported.
- **Writes** are atomic (temporary file in the same directory, then rename),
  keep the file's indentation, key order, line endings and a leading BOM, and
  never create a backup file inside the repository. Concurrent installs are
  serialised by an exclusive lock file next to the settings file.
- **Invalid JSON** aborts with a message and changes nothing.
- `.claude/settings.local.json` is excluded from Skry snapshots, so an install
  never shows up in a session's diff.

`skry hooks status` reports per scope: installed events, granularity, whether
the command resolves, whether `--otel` keys are set, legacy entries, and
whether the repository is initialised and (for `user` scope) enrolled.

## 5. Hook runtime

### 5.1 Contract for every hook (`skry hook <agent> <event> --scope <scope>`)

- **Fast entry.** `skry hook` and `skry internal` are dispatched before the
  CLI loads its other commands (DESIGN §5.1), so the dashboard, judge and
  their dependencies are never imported on this path.
- **Input.** Reads stdin up to 1 MiB (more: exit 0, logged as
  `input-too-large`). Parses JSON and copies only these fields into a typed
  record; the parsed object is then dropped:
  - Claude Code: `session_id`, `transcript_path`, `cwd`, `hook_event_name`,
    `source` (SessionStart), `reason` (SessionEnd), `model` (SessionStart).
  - Cursor: `conversation_id` (the agent session id), `hook_event_name`,
    `model`, `workspace_roots`, `tool_name`, `duration`, `reason`.
  Session ids must match `^[A-Za-z0-9._-]{1,128}$`, else the event is dropped.
- **Repository.** `git rev-parse --show-toplevel` from `cwd` (Cursor: the
  first workspace root). Not a git repository, not initialised, or (user
  scope) not enrolled: exit 0.
- **Database.** Opened without running migrations or writing the schema
  version. A data directory that still needs the `.agentlens` migration, or a
  schema older than the hook expects, makes the hook exit 0 and log
  `needs-migration`; the next ordinary `skry` command migrates.
- **Never fails the agent.** Every error is caught and the process exits 0
  with empty stdout. Errors go to `.skry/logs/hooks.log` (1 MiB, rotated once)
  as an error code, the exception class and the event name; never an
  exception message, which can quote the input (a `JSON.parse` error does).
- **Event record.** One `capture_events` row: source, agent session id, event,
  time. `skry doctor` shows the last capture per source from it, and §5.2
  uses it as an activity signal. No digest of the input is stored.

### 5.2 Opening a session (`SessionStart`; `UserPromptSubmit` in `turn` mode; Cursor `sessionStart`)

The snapshot is written first; everything after it runs in one
`BEGIN IMMEDIATE` transaction, so two hook processes for the same event (two
installed scopes, a retried hook) cannot both open a session. A partial
unique index on open hook sessions (`capture_source`, `agent_session_id`)
backs this up.

1. **Same agent session already open:** keep it, exit. In `session` mode this
   covers `resume`, `compact` and `clear` of the same id; a `fork` has a new id
   and gets a new session. In `turn` mode an open turn at `UserPromptSubmit`
   means the previous turn was interrupted: close it with
   `ended_reason = 'interrupted'` and this snapshot as its `s1` (§5.3), then
   open the new turn.
2. **A manual, `skry run` or `skry watch` session is open** in this
   repository: exit. That session already covers this work (DESIGN §5.2).
3. **Another agent session's hook session is open** in this repository: if it
   shows no activity for 2 hours, it is abandoned (closed with
   `ended_reason = 'abandoned'` and this snapshot as `s1`). Activity is the
   newest of: its transcript's modification time, its subagent transcripts',
   and its last `capture_events` row (the only signal for Cursor). Two hours
   is longer than a lunch break or a long build. Otherwise both sessions stay
   open and both are marked `overlapped`; their diffs can contain each other's
   edits, and the dashboard says so.
4. **Insert** the session row: `capture_state = 'open'`, `agent_session_id`,
   `capture_source`, `transcript_path`, `s0_sha`, and in `turn` mode
   `turn_index`.
5. **Start the worker** (§5.4) for the baseline and exit.

A late event for an abandoned agent session (its `Stop` or `SessionEnd`
arrives after all) opens a continuation session starting at the abandoned
session's `s1`, so its work is still scored, never rewritten into the closed
row.

### 5.3 Closing a session (`SessionEnd`; `Stop`/`StopFailure` in `turn` mode; Cursor `sessionEnd`)

Write `s1`; in one transaction set `s1_sha`, `ended_at`, `ended_reason` (the
agent's `reason`, `'api-error'` for `StopFailure`) and
`capture_state = 'pending'`; start the worker; exit. In `turn` mode
`SessionEnd` closes a turn still open; a turn with no change
(`tree(s1) = tree(s0)`) is deleted rather than scored. Work done between two
turns (the user's own edits after `Stop`, before the next prompt) belongs to
no turn: it is in neither turn's snapshots.

### 5.4 Worker (`skry internal drain <repo>`)

- **Queue.** The `sessions` rows are the queue: hook sessions that are open
  without a baseline, or `pending`, in `started_at` order. Hooks never wait for
  the worker.
- **One worker per repository.** A single `capture_worker` row in the
  repository database is the lock: owner id, PID and `heartbeat_at`. A worker
  takes it in a `BEGIN IMMEDIATE` transaction when it is free or its heartbeat
  is older than 2 minutes, refreshes the heartbeat every 20 seconds while it
  works, and releases it when done. The heartbeat, not the PID, decides
  staleness, so a reused PID or a long check run never confuses it.
- **No row left behind.** A hook always starts a worker; one that finds the
  lock held exits at once. The worker that holds it, after finding the queue
  empty, releases the lock, reads the queue once more and, if a row is
  waiting, takes the lock again (or leaves it to the worker that just did).
- **Spawn.** `process.execPath` with argv only (no shell), `detached`,
  `stdio: 'ignore'`, `windowsHide: true`, `unref()`.
- **Checks.** Both `s0` and `s1` are checked in detached worktrees
  (`runChecksAt`, which links dependency directories, DESIGN §8). The agent
  keeps editing while the worker runs; checking the live tree would race the
  agent or mix runs from two environments. A tree checked before in a
  worktree with the same toolchain is answered by the check cache (ADR-0014,
  whose key includes the context and the toolchain), so consecutive sessions
  chain: the previous session's final run is the next one's baseline. Results
  from live-tree runs (`skry watch`, `skry run`) are never reused here.
- **Then** score (DESIGN §5.5), run the readers (§6–§8) and `resolveCost`
  (§9); `capture_state` becomes `done`.
- **Checks that cannot run.** Each check result records whether its run
  timed out or could not start (`runChecks` already knows; the result gains
  the two flags). A kind whose baseline could not run is left out of the
  comparison, and the session gets `score_status = 'partial'`; if no kind ran
  on both sides, `score = NULL` with `score_status = 'no-baseline'`. A kind
  that produced no parsed results on both sides (a test runner that needs a
  gitignored file a worktree lacks, such as `.env` or generated code) counts
  as not runnable too: the session gets `score = NULL` and
  `score_status = 'checks-unrunnable'`, and `skry doctor` says which kind and
  suggests `skry watch`, which checks the live tree. A session is never
  scored against nothing, so it never looks clean by default.
- **Failure.** A worker that dies leaves its row as it was; the next worker
  resumes it. Each attempt increments `capture_attempts`; after 3 the row is
  `capture_state = 'failed'` with `score_status = 'capture-failed'`, skipped
  by later workers and listed by `skry doctor`, so one bad row never blocks
  the sessions after it.

## 6. Claude Code transcript reader

- **Path check.** `transcript_path` must resolve (real path) under the real
  path of `$CLAUDE_CONFIG_DIR/projects` or `~/.claude/projects`; otherwise it
  is ignored (threat C2). Subagent transcripts are
  `<dir>/<session_id>/subagents/*.jsonl` and are included.
- **Window.** Only lines whose timestamp falls in the Skry session's
  `[started_at, ended_at]` are counted. This keeps a resumed or forked agent
  session, or another turn, from counting this session's requests twice.
- **Streaming.** A streaming line splitter; a line over 8 MiB is skipped and
  counted; each line is parsed with `JSON.parse` inside a `try` and checked
  against a per-type shape.
- **Usage.** `assistant` lines, de-duplicated by `message.id` (per field, the
  maximum of the copies, which also tolerates a partial last line). Input,
  output, cache read and cache write tokens; model per message; the session
  model is the one with the most output tokens. Each response's request id is
  kept for the OTLP coverage check (§7.1).
- **Cost.** Priced from the pricing table (`'priced'`), or `null` when a
  model in the window is not in it. Claude Code's own reported cost comes
  from OTLP (§7.1). Checked when the reader was built (Claude Code 2.1.312
  to 2.1.351, December 2026): assistant lines carry no cost; a
  `type: "cost-state"` line holds the running total for the whole agent
  session (`totalCostUSD`, per-model `modelUsage`) with no timestamp. It cannot be limited to a
  session's window (a turn, a resumed session), so it is counted as an unused
  line type and never read as a reported cost.
- **Cache writes** are priced by duration from `usage.cache_creation`
  (`ephemeral_5m_input_tokens` at 1.25x the input rate,
  `ephemeral_1h_input_tokens` at 2x); a transcript written before that split
  existed is priced at the 5-minute rate, the only one then.
- **Waiting.** The worker reads the transcript once it and its subagent
  transcripts have not changed for 500 ms, or after 5 s.
- **Tool calls.** `tool_use` blocks matched to `tool_result` blocks by id:
  count per tool name, errors from `is_error`, duration from the timestamps.
  Unmatched calls are counted with no duration.
- **Only structure is read.** Content blocks are touched only for `type`,
  `id`, `name`, `tool_use_id` and `is_error`.
- **Parse statistics.** Lines read, skipped by type, malformed, oversize. More
  than half malformed is a parse failure, not partial numbers. The statistics
  are stored with the usage and shown by `skry doctor`, which is how a format
  change becomes visible on a real machine.

Throughput budget: ≥ 20 MB/s on one core (DESIGN §9), measured on a generated
50 MB transcript.

## 7. Other sources

### 7.1 Claude Code OTLP (`skry otel serve`)

- **Process.** A foreground command the user runs. It binds `127.0.0.1` only,
  on port 14318 by default (4318 is the standard collector port and often
  taken; `--port` changes it).
- **Setup.** `skry hooks install --otel` writes `CLAUDE_CODE_ENABLE_TELEMETRY=1`,
  `OTEL_LOGS_EXPORTER=otlp`, `OTEL_METRICS_EXPORTER=otlp`,
  `OTEL_EXPORTER_OTLP_PROTOCOL=http/json` and
  `OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:14318` (`--otel-port`
  changes it) into the `env` block of the **user** settings
  (`$CLAUDE_CONFIG_DIR/settings.json` or `~/.claude/settings.json`). An
  earlier revision of this design said local-scope settings; Claude Code
  2.1.282 and later ignore these variables in project and local settings
  (apart from values that turn telemetry off), so user settings are the only
  place a non-managed install can put them. The block then applies to every
  Claude Code session of the user, which matches a per-user receiver; while
  `serve` is not running, Claude Code's exports fail quietly. Install refuses,
  naming each variable and where it is set but never its value, if any
  `OTEL_*` or `CLAUDE_CODE_ENABLE_TELEMETRY` variable is already set in the
  environment or in any settings file Claude Code merges (user, project,
  local, and the file-based managed settings with their `managed-settings.d`
  drop-ins), other than the values Skry itself wrote: Skry never redirects
  telemetry someone else configured. MDM and server-managed policies cannot
  be read from a file and are not checked. What was written is recorded in
  `<Skry config dir>/otel-settings.json`; `skry hooks uninstall --otel`
  removes exactly the keys that still hold Skry's values, and the `env` object
  when that emptied it. Without `--otel`, `serve` prints the block to paste.
- **Requests.** `POST /v1/logs` and `POST /v1/metrics` with
  `Content-Type: application/json` only; protobuf gets `415` with the variable
  to set. `Host` must be `127.0.0.1:<port>` or `localhost:<port>` (DNS
  rebinding); a request with an `Origin` header is refused (`403`); no CORS
  headers; body limit 4 MiB (`413`), also after gzip decompression; `400` on
  bad JSON. The response is `{}` (full success), also when every record was
  dropped.
- **Format.** Checked against Claude Code's monitoring documentation
  (December 2026, Claude Code 2.1.351): events carry the short name in the
  `event.name` attribute (`api_request`) and are documented as
  `claude_code.api_request`; the reader also accepts the name in the
  record's `eventName` field or body. Numbers arrive as strings or as OTLP
  numbers. Metrics are delta sums by default
  (`OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE`); cumulative series
  are also read.
- **What is kept.** Log records `claude_code.api_request` (`model`,
  `cost_usd_micros`, else `cost_usd`, `duration_ms`, `input_tokens`,
  `output_tokens`, `cache_read_tokens`, `cache_creation_tokens`,
  `request_id`) and `claude_code.tool_result` (`tool_name`, `success`,
  `duration_ms`), keyed by the `session.id` attribute, each value checked
  against a strict pattern. Every other event, including
  `claude_code.user_prompt`, and every other attribute (prompt, tool input,
  error text, e-mail) are dropped unread. From metrics, the
  `claude_code.cost.usage` and `claude_code.token.usage` sums per
  `session.id`. Retried exports are de-duplicated by request id (else client
  request id, else event sequence) and tool use id.
- **Store.** Telemetry is per machine, not per repository: rows go to
  `otel.db` in Skry's per-user data directory (`SKRY_DATA_DIR`, else
  `%LOCALAPPDATA%\skry`, `~/Library/Application Support/skry` or
  `$XDG_DATA_HOME/skry`), keyed by `session.id`, deleted after 30 days. The
  worker reads the rows for its agent session id and window into an
  `AgentUsage` with `source = 'claude-code-otel'`. Claude Code exports events
  every 5 s, so when the store already has events for the session but not all
  of the transcript's requests, the worker polls it for up to 7 s.
- **Coverage.** The receiver sees only requests made while it ran. OTLP cost
  counts as complete when every request id the transcript lists for the
  window has an `api_request` event. If the transcript carries no request ids,
  the check compares the number of responses per model instead. Without a
  readable transcript there is nothing to compare with, and the events are
  used as they are. Metric sums carry no request ids; they are used only for
  a session with no readable transcript and no events. A delta point counts
  in the one window its interval ends in, so adjacent turns never both count
  it; a point that starts inside the window and ends after it leaves the
  window's sums short, and the cost is then not taken as complete.

### 7.2 Codex CLI, Gemini CLI and Aider (`skry run --agent <name>`)

`skry run --agent codex|gemini|aider -- <command>` records the agent's session
files and their sizes before the command starts, and compares after it ends:

- **Codex:** `$CODEX_HOME/sessions/**/rollout-*.jsonl` (default `~/.codex`),
  shared by all of the user's repositories. A rollout counts only if its
  recorded working directory (`session_meta.cwd`) is inside this repository; a
  file that existed before is read only from the recorded offset on, so a
  resumed rollout's earlier usage is not counted again. Lines before the
  offset are still read for the working directory and the running cumulative
  total. Idle rollouts may be compressed to `.jsonl.zst` and written back as
  plain `.jsonl` on resume, so counted lines must also carry a timestamp
  inside the session's span (with a 5 s margin). Per-response usage
  (`token_usage_record`, else `token_count.last_token_usage` when the
  cumulative total moved), never cumulative totals summed; a response id seen
  in another rollout of the run (a subagent's thread) is counted once;
  `input_tokens` includes cached and cache-write input, which are split out;
  tool calls matched by call id. Rollouts persist no tool result, success flag
  or duration, so Codex tool calls are counts with no errors or durations.
  Cost `null`.
- **Gemini:** `~/.gemini/tmp/<project>/chats/session-*.jsonl`, subagent chats
  in `chats/<parent>/`, and the legacy `.json` (`GEMINI_CLI_HOME` replaces the
  home directory). A project directory is this repository's when its
  `.project_root` marker names a path inside it, or when its name is the
  SHA-256 of the repository path (before Gemini CLI's slugs). The file is
  replayed the way Gemini CLI loads it (later records replace earlier ones
  with the same id; `$set` metadata updates, whose `messages` list replaces
  all; `$rewindTo`; `$patch` removals and reordering; content and tool-result
  patches carry no usage) as it was before and after the run; the Gemini
  messages that are new, or whose usage changed, are this run's. Input is
  `input − cached + tool`, output `output + thoughts`; a tool call with
  `status: "error"` counts as an error. Cost `null`.
- **Aider:** `<repo>/.aider.chat.history.md` (or the file named by
  `--chat-history-file` in the wrapped command or `AIDER_CHAT_HISTORY_FILE`),
  from the recorded offset. The run's cost is the sum of its `Cost: $a
  message` figures (`reported`); a reply without a cost line (a model Aider
  has no prices for) makes the cost `null`. Token counts are as printed
  (`1.2k`, `12k`), so they are rounded. `sent` already includes cache writes,
  which are split out. The history file, `.aider.input.history` and the
  `.aider.tags.cache.v3`/`v4` directories are excluded from both snapshots,
  so they never show up in the session's diff.

The exact field paths for each format live in the reader modules and their
fixtures.

`skry ingest <agent> --session <skry-id> [file]` attaches a log to a session
that was not run through `skry run` (backfill). `--dry-run` lists the agent
sessions found for the repository (or in the file) with their time spans, for
the user to pick from, and what the cost would become. An agent session is a
Codex rollout, a Gemini chat file or an Aider run; with several, the user
names one with `--agent-session`. Nothing is attached automatically by time
overlap. Attaching replaces the session's earlier usage from that agent, so it
can be repeated, and re-resolves the cost by §9, except that a manual cost
stays unless the agent reports one and a reported OTLP cost always stays (its
completeness is decided at capture and not stored).

### 7.3 Cursor

Hooks only (§4, §5). `postToolUse` and `postToolUseFailure` add to the open
session's tool-call counts (`tool_name`, `duration` in milliseconds), under
the source `cursor-hooks`, as each hook arrives. Checked against Cursor's
hooks reference (December 2026; `cursor.com/docs/agent/hooks`, now served
from `docs.grok.com/build/agents-window/hooks`):

- Both events carry the common fields (`conversation_id`, the Skry agent
  session id, `workspace_roots`, `model`, …) plus `tool_name`, `tool_input`,
  `tool_use_id`, `cwd` and `duration`; `postToolUse` adds `tool_output`,
  `postToolUseFailure` adds `error_message`, `failure_type` (`error`,
  `timeout`, `permission_denied`) and `is_interrupt`. Only `tool_name`
  (checked against a strict pattern, else stored as `unknown`), `duration`,
  `tool_use_id` and `is_interrupt` are read; input, output and error text are
  never read.
- A failure counts as a tool error unless `is_interrupt` says the user
  cancelled it.
- The call goes to the agent session's open Skry session, or to one that has
  ended and is still queued for the worker (a hook may arrive just after
  `sessionEnd`); with neither, it is only recorded as an event.
- Hooks installed in two scopes fire twice: a `tool_use_id` already counted
  for the session (`hook_tool_uses`) is ignored.
- At capture, the worker stores a `cursor-hooks` usage row with null tokens,
  model and cost. Storing it leaves the hook-added tool counts alone, so a
  retried attempt never loses or doubles them. The session's cost is
  `unknown`; the dashboard says "not reported by Cursor".

## 8. Data model (schema v5)

| Table | Content |
|---|---|
| `sessions` (new columns) | `agent_session_id`, `capture_source`, `capture_state`, `capture_attempts`, `transcript_path`, `s0_sha`, `s1_sha`, `turn_index`, `ended_reason`, `overlapped`, `score_status`, `cost_source`; `score` and `cost_usd` become nullable |
| `agent_usage` (new) | one row per (session, source, agent session id): model, four token counts, cost, cost source, start, end, active time, parse statistics |
| `tool_calls` (new) | per (session, source, tool name): count, errors, total duration |
| `capture_events` (new) | source, agent session id, event, time; the newest 10,000 kept |
| `capture_worker` (new) | the single worker lock row of §5.4 |
| `hook_tool_uses` (new) | per (session, `tool_use_id`): Cursor tool calls already counted (§7.3) |

The current schema (v4) has none of these, although DESIGN §5.6 and §6.1
describe some of them; §13 corrects that. The OTLP store is a separate
per-user database (§7.1). The migration and its test hold the exact DDL,
including the partial unique index of §5.2. `sessions.tokens`, `cost_usd` and
`cost_estimated` stay and are filled from §9, so existing queries keep
working.

## 9. Cost and tokens shown for a session

`resolveCost` (DESIGN §5.5) takes the session's `AgentUsage` rows in addition
to manual tokens and the diff, and returns a nullable cost with its source:

1. **Reported:** complete OTLP for the window (§7.1), else Aider's session
   cost.
2. **Priced:** transcript tokens × the pricing table, when every model in the
   window is in the table.
3. **Manual:** tokens typed by the user (`skry session end --tokens`).
4. **Unknown:** a session that an agent reader identified (Claude Code,
   Cursor, Codex, Gemini, Aider) but that rules 1–3 do not cover: `null`.
5. **Estimated:** only for sessions no agent reader identified (manual,
   `skry watch`, `skry run` without `--agent`): from the diff (DESIGN §5.5),
   marked as an estimate.

Tokens come from the transcript, else OTLP, else the other readers.
`cost_source` stores which rule applied, and every view shows it.

The pricing table (`src/capture/pricing.ts`) holds input, output, cache read
and cache write rates per Claude model id from the published price list,
with the date it was taken. A model not in the table yields `null`, not a
guess.

## 10. Failure modes (added to DESIGN §8)

| Situation | Behaviour |
|---|---|
| Worker dies mid-run | Row unchanged; the next worker resumes it; after 3 attempts `failed` / `capture-failed`, listed by `skry doctor` |
| Worker lock holder dies | Its heartbeat stops; the lock is free after 2 minutes |
| Baseline of a check kind times out or cannot start | That kind is left out, `score_status = 'partial'`; none left: `NULL`, `no-baseline` |
| Checks need gitignored files a worktree lacks | `NULL`, `checks-unrunnable`; `skry doctor` points to `skry watch` |
| Agent crashes without `SessionEnd` | Closed as `abandoned` when another agent session starts after 2 idle hours (§5.2), or by `skry doctor --repair`; a late event opens a continuation session |
| Transcript missing or unreadable | Session scored; usage from other sources, else cost `null`; `skry doctor` shows the parse statistics |
| Hook input malformed, data directory needs migrating | Event dropped, logged by code; agent unaffected |
| The same hook fires from two scopes | One session; the transaction and unique index drop the second |
| Two agent sessions in one repository | Both scored, both marked `overlapped` |

## 11. Threats (added to DESIGN §10)

| # | Threat | Mitigation |
|---|---|---|
| C1 | Hook input carries prompts, assistant text or emails into logs or the database (I) | Field allow-list before any logging; logs carry error codes only; a canary property test feeds random extra fields and malformed input containing a marker string and asserts the marker never reaches the database or `hooks.log` |
| C2 | A forged `transcript_path` makes Skry read an arbitrary file (I) | Real-path containment under the Claude config `projects` directory |
| C3 | `hooks install` corrupts or rewrites the user's settings (T) | Ownership rule, atomic write, refuse invalid JSON; property test: install then uninstall returns the original document for arbitrary existing hook configurations |
| C4 | Hooks slow down or fail the agent (D) | No checks, migrations or waiting in the hook, always exit 0; hook latency benchmark |
| C5 | A web page posts to the OTLP receiver (S/T) | Loopback bind, `Host` check, JSON content type only (so no CORS-simple request is accepted), body limit |
| C6 | Untrusted JSONL makes a reader hang or allocate without bound (D) | Streaming reader, 8 MiB line cap, per-line `try` |
| C7 | Command injection through `cwd` or a session id (E) | argv-only spawns, session id pattern |
| C8 | A cloned repository makes a user-scope hook run its checks (E) | Scope in the hook command; enrolment list outside the checkout (§4.1) |

## 12. Alternatives considered

- **Check the live tree, fall back to a worktree when it moved** (revision 1).
  Rejected: with hooks the agent edits within seconds, so the fallback became
  the normal path and baseline and final ran in different environments.
- **Reuse the previous session's final results directly as the baseline.**
  Rejected: that session may have run on the live tree, and an install in
  between would go unnoticed. The check cache gives the same chaining with
  the environment and toolchain in its key.
- **A lock taken by hooks** (revision 1), **a PID lock file** (revision 2).
  Rejected: a hook would wait behind a check run; a PID alone is fooled by
  reuse and, with no time limit, can stay held forever. A heartbeat row is
  neither.
- **Attach logs to sessions by time overlap** (revision 1). Rejected: Aider
  has no per-message times, and overlaps are ambiguous. `skry run` sees
  exactly which files the run wrote, and from which offset.
- **Turns chained at `Stop` without `UserPromptSubmit`** (revision 2).
  Rejected: the user's own edits between turns would be scored as the next
  turn's. `UserPromptSubmit` gives the exact start; its prompt is dropped by
  the same allow-list as `Stop`'s assistant text, at the cost of one snapshot
  per prompt.
- **Run the baseline inside `SessionStart`.** Exact, but blocks the agent for
  a whole check run on a cache miss.
- **OTLP protobuf.** Rejected for now: it needs a decoder dependency, and
  Skry sets the exporter protocol itself. Revisit if users share a collector
  that only speaks protobuf.
- **An always-on daemon** tailing transcripts and hosting OTLP. Rejected: a
  process the user did not start, with its own lifecycle and updates.
- **Trusting `.skry/` in a checkout for user-scope hooks.** Rejected: a cloned
  repository can contain it (C8).
- **Project scope as the default.** Rejected: it commits a command that fails
  for teammates without Skry.

## 13. Changes to parent documents

Made in the pull request that landed this design.

- **DESIGN §5.1:** `skry hooks install|uninstall|status|unenrol`,
  `skry hook <agent> <event> --scope`, `skry internal drain`,
  `skry otel serve`, `skry ingest <agent> --session`; the fast entry for
  `hook`/`internal`.
- **DESIGN §5.2:** hook sessions check `s0` and `s1` in worktrees (replacing
  "Baselines are checked on the live tree… a detached worktree of `s0` was
  considered and rejected" for hook sessions); `turn` mode boundaries of §4.2;
  `abandoned`, `overlapped`, continuation sessions; a missing baseline is
  `NULL`, not 100.
- **DESIGN §5.3:** OTLP is JSON only on port 14318 with a per-user store;
  Cursor uses `sessionStart`/`sessionEnd`/`postToolUse(Failure)` through
  `skry hook cursor`; the cost rule of §9 replaces the old precedence.
- **DESIGN §5.6 and §6.1:** the tables and columns of §8 are new in schema v5
  (the current text lists some of them under v4); `capture_events` has no
  payload digest; `agent_session_id` is not unique per source (turns,
  resumes).
- **DESIGN §7:** the hook flow of §5 replaces the old one (a detached
  `skry internal baseline`, a lock file, a finalize worker that waits).
- **DESIGN §8, §10:** the failure modes of §10 and the threats of §11.
- **DESIGN §12:** reader fixtures are generated, not recorded.
- **DESIGN §15:** turn granularity is no longer an open risk; OTLP coverage
  and the transcript's reported cost are.
- **ADR-0004:** `hooks install --otel` also writes OTLP variables into the
  `env` block of user settings (§7.1; recorded and removed exactly; no
  backup file); the cost order is the one in §9; readers ship with generated
  fixtures.
- `skry adapter claude-code` (a manual `Stop`-hook recipe) is removed in
  favour of `skry hooks install` (§4.3).

## 14. Testing

- **Generated fixtures** (`test/fixtures/capture/generate.ts`,
  `otlp.ts` and `agents.ts`, seeded) for every source: Claude Code transcripts with split responses, subagents,
  unknown line types and a truncated last line; Codex rollouts, including a
  resumed one; Gemini files with replacements and rewinds; Aider histories;
  Cursor and Claude Code hook payloads; OTLP JSON bodies. The generator writes
  the expected `AgentUsage` alongside, and contract tests compare readers to
  it. One small hand-written fixture per documented format variant.
- **Property tests (fast-check):** splitting a response across lines never
  changes totals; install then uninstall restores arbitrary settings
  documents; random extra input fields and a canary string never reach the
  database or logs (C1).
- **Integration:** a fake agent calls `skry hook claude-code` with generated
  input against a temporary repository, in `session` and `turn` mode, and the
  test asserts scored sessions with usage, chaining (one check run per
  distinct tree), interrupted turns, duplicate events from two scopes,
  `overlapped`/`abandoned`/continuation handling, a worker killed mid-run and
  the attempt limit.
- **Benchmarks** (raw output committed, DESIGN §9): hook wall time p50/p95
  over 50 runs on a 50,000-file repository; transcript reading throughput.

## 15. Implementation plan

Each step is one pull request with tests; the handoff's 3a–3d map as shown.

0. **Prerequisites** (3a) — seed the snapshot's temporary index from the
   user's index (`git rev-parse --git-path index`, keeping its modification
   time so racily-clean entries are still re-read, and clearing
   assume-unchanged marks), with a benchmark on 50,000 files; a fixed
   committer identity for snapshots; the fast `hook`/`internal` entry. If the
   benchmark misses 250 ms at p95, the next steps are git's untracked cache
   and fsmonitor for the temporary index, and a documented budget per
   repository size.
1. **Schema v5, worker and hook runtime for Claude Code, `session` mode**
   (3a) — `src/capture/hook.ts`, `src/capture/worker.ts`, the migration,
   timed-out/start-failed flags on check results, failure modes, integration
   test, hook benchmark.
2. **`skry hooks install|uninstall|status|unenrol`** (3a) — settings editing,
   enrolment file, `hooks-state.json`, legacy recipe detection, round-trip
   property test.
3. **`turn` granularity** (3a).
4. **Transcript reader, pricing table, `resolveCost` with `AgentUsage`**
   (3b) — fixture generator, contract and property tests, throughput
   benchmark; dashboard usage panel with `cost_source` and tool calls.
5. **`skry otel serve`** and `--otel` install (3c).
6. **Codex, Gemini and Aider readers, `skry run --agent` attribution,
   `skry ingest --session`** (3d).
7. **Cursor hooks** (3d).
