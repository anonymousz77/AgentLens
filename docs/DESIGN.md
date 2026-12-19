# Skry — System Design

> Skry (formerly AgentLens) measures whether an AI coding-agent session left a
> codebase better or quietly worse, and what it cost. This document is the
> engineering design of record. Decisions with real alternatives are recorded
> as ADRs in [`docs/adr/`](adr/); this document links to them instead of
> repeating them.

| | |
|---|---|
| Status | Accepted — living document, updated with each architectural change |
| Scope | CLI + local store, capture sources, check engine, scoring, dashboard, Skry Cloud |
| Audience | Contributors, reviewers, operators of a self-hosted Skry Cloud |

---

## 1. Problem

Coding agents (Claude Code, Codex CLI, Gemini CLI, Cursor, Aider) now write a
large share of code. Their failure mode is silent: a session "finishes", the
agent reports success, and only later does someone notice that two tests went
red, a type error was suppressed, or the session burned $14 of tokens on a
two-line fix. Teams have no per-session record of **quality delta** (did the
project's own checks get better or worse?) joined with **effort** (tokens,
cost, tool calls, wall time).

Skry answers three questions for every agent session:

1. **Quality** — what happened to the project's own tests, type-checker and
   linter between the start and the end of the session? (0–100 score with an
   itemised breakdown.)
2. **Attribution** — which change introduced a regression? (diff-hunk
   attribution inside a session; `O(log n)` bisection across commits.)
3. **Effort** — how many tokens, dollars, tool calls and minutes did it take?
   (read from the agent's own records, never guessed when real data exists.)

## 2. Goals and non-goals

### Goals
- **G1 Zero-config local value.** `npx skry init` then a real score on the
  user's own repo in under a minute; no account, no network.
- **G2 Real capture.** Session boundaries and effort come from the agent's own
  surfaces (Claude Code hooks/transcripts/OpenTelemetry, Codex/Gemini rollouts,
  Cursor hooks, Aider history). The git-diff estimate is the fallback, and is
  labelled as an estimate.
- **G3 Deterministic, explainable scoring.** Same inputs → same score, with a
  breakdown a reviewer can audit. Weights are user-configurable.
- **G4 Safe by default.** Skry runs the project's own commands; it must never
  corrupt the repo, leak credentials to child processes it does not need to,
  or expose local data to the network.
- **G5 Optional team mode.** `skry push` syncs *summaries* (never source code by
  default) to a self-hostable Skry Cloud with per-org isolation.
- **G6 Fast enough to be invisible.** Hooks fire on every agent turn; their
  overhead and the check pipeline have explicit budgets (§9).

### Non-goals
- Replacing CI. Skry's CI mode gates on the *delta* a change introduces; it is
  not a test runner.
- Judging code quality with an LLM by default. The LLM judge is opt-in, stored
  separately and never blended into the deterministic score (see §5.8).
- Capturing prompt or response text. Skry records counts, timings, tool names
  and costs. Prompt text is never persisted by the capture layer.
- Hosting a multi-tenant SaaS with billing. Skry Cloud is self-hostable team
  infrastructure; the public deployment exists to demonstrate it.

## 3. Current state (audit of `main` @ a845542, 2026-12-11)

| Area | Finding | Resolution |
|---|---|---|
| Build/test | `tsc` clean, 25 files / 252 tests pass | Kept; CI added (PR #1) |
| CI | Only workflow ran the tool's own PR scoring; no tests/typecheck; Node 20 (EOL) | `ci.yml` test gate; OS × Node matrix |
| Naming | README quickstart `npx agentlens init` installs an unrelated npm package | Rename to Skry, publish `skry` ([ADR-0002](adr/0002-rename-to-skry.md)) |
| Parsers | pytest summary read positionally (failed-first output mis-parsed); vitest same defect | Fixed by name (PR #2 for pytest; vitest in parser hardening) |
| Check runner | Sequential `spawnSync(shell:true)`, full environment inherited, no cancellation | Async pool + sandbox policy ([ADR-0005](adr/0005-check-execution-pool-and-sandbox.md)) |
| Local API | `Access-Control-Allow-Origin: *` on `localhost:4319` lets any website read session data; no Host check (DNS rebinding) | Same-origin only, Host allow-list (§10) |
| Static server | Traversal guard uses bare `startsWith` (sibling-prefix bypass), no URI decoding | `path.relative` containment check, decode + reject NUL |
| Cost | Diff-size heuristic unless tokens passed by hand | Real usage from transcripts/OTLP ([ADR-0004](adr/0004-layered-session-capture.md)) |
| Dashboard API | `listSessionsSummary` runs one regressions query per session (N+1) | Single aggregate query + pagination |
| Repo hygiene | No LICENSE file, no SECURITY/CONTRIBUTING/CHANGELOG, no templates | Added |

## 4. System context

```
                        ┌───────────────────────────── developer machine ─────────────────────────────┐
                        │                                                                            │
  Claude Code ──hooks──▶│  skry hook <event>  ──┐                                                     │
  (stdin JSON)          │                        │                                                    │
  Claude Code ──OTLP───▶│  skry otel (127.0.0.1:14318) ┐                                              │
  (http/json)           │                        │     │                                              │
  ~/.claude/projects ──▶│  transcript reader ────┼─────┼──▶  Capture normaliser ──▶ SQLite (.skry/)  │
  ~/.codex/sessions  ──▶│  codex / gemini /      │     │          │                       ▲   │       │
  ~/.gemini/tmp      ──▶│  aider readers ────────┘     │          │                       │   │       │
  Cursor hooks.json  ──▶│  skry hook --source cursor ──┘          ▼                       │   ▼       │
                        │                                 Session lifecycle ──▶ Check engine │ Dashboard│
  git working tree  ◀──▶│  snapshot / diff (git plumbing)   (start/finalize)   (pool+sandbox)│ :4319    │
                        │                                                                │  │          │
                        │  skry push ── summaries only, redacted ────────────────────────┼──┘          │
                        └────────────────────────────────────────────────────────────────┼─────────────┘
                                                                                         │ HTTPS, Bearer API key
                                                    ┌──────────────── Skry Cloud ─────────▼──────────────┐
                                                    │ Vercel Functions  POST /api/v1/ingest              │
                                                    │   validate → auth (hashed key) → rate limit →      │
                                                    │   idempotent upsert                                │
                                                    │ Supabase Postgres (RLS per org, pg_cron retention) │
                                                    │ Org dashboard (same React UI, Supabase Auth + RLS) │
                                                    │ Sentry (API + dashboard errors, traces)            │
                                                    └────────────────────────────────────────────────────┘
```

**Trust boundaries** (numbered for the threat model in §10):
- **TB1** agent process → Skry (hook stdin, transcript files, OTLP requests).
- **TB2** Skry → child processes it spawns (project test/type/lint commands).
- **TB3** browser → local dashboard server (`127.0.0.1:4319`).
- **TB4** developer machine → Skry Cloud (public internet).
- **TB5** org member's browser → Supabase (RLS is the only gate).

## 5. Components

### 5.1 CLI (`src/cli`, `src/commands`)
A thin `commander` front-end. Every command is a function taking `(cwd, options)`
and returning data; printing is separate so commands are testable and callable
from the library API. Heavy subsystems (dashboard server, OTLP receiver, judge,
cloud client) are loaded with dynamic `import()` so `skry hook` and
`skry --version` pay only for what they use (§9). `skry hook` and the
`skry internal` worker commands are dispatched before the other commands are
even registered.

Public surface (`skry --help`):

| Command | Purpose |
|---|---|
| `init` | Create `.skry/` (DB, config, `.gitignore`), migrating `.agentlens/` if present |
| `session start/end` | Manual session boundaries |
| `run --agent X -- cmd` | Wrap any CLI agent: baseline → run → finalize; for `codex`, `gemini` and `aider`, also read the run's usage from the agent's records |
| `watch` | File-activity boundaries with a quiet period |
| `hooks install/uninstall/status/unenrol` | Install Claude Code (and Cursor) hooks per scope ([capture design](designs/capture.md) §4) |
| `hook <agent> <event> --scope S` | Hook entry point (reads event JSON on stdin) |
| `ingest <agent> --session <id> [file]` | Attach a Codex, Gemini CLI or Aider session's usage to a session not run through `skry run` (`--dry-run` lists the candidates) |
| `otel serve` | Local OTLP/HTTP (JSON) receiver for Claude Code events and metrics |
| `check`, `score`, `sessions`, `stats`, `compare` | Inspect |
| `bisect <session>` | Find the first commit that introduced a check regression |
| `ci`, `ci init` | Score a PR and gate the build |
| `judge`, `judge calibrate` | Optional LLM judge |
| `dashboard [--demo]` | Local web UI |
| `push`, `cloud login/status` | Skry Cloud sync |
| `doctor` | Capture diagnostics: last hook event per agent, worker queue, failed captures, sessions whose checks could not run, reader parse statistics, the capture log |

### 5.2 Session lifecycle and git capture (`src/pipeline.ts`, `src/git`)
A session is the interval between a **baseline** and a **finalize**:

1. **Baseline**: write a snapshot commit of the working tree (including
   untracked, non-ignored files) using a *temporary index file*
   (`GIT_INDEX_FILE`), so the user's real index and branch are never touched;
   run checks; store `phase='baseline'` results.
2. **Finalize**: snapshot again, `git diff s0 s1` (numstat + patch), run checks,
   compute score and regressions, resolve effort (§5.3), store in one
   transaction.

Snapshot commits are dangling objects (no ref), so they cost nothing and are
reclaimed by `git gc`. Boundary sources, in priority order:

| Source | Start | End | Agent identity |
|---|---|---|---|
| Claude Code hooks | `SessionStart` (`turn`: `UserPromptSubmit`) | `SessionEnd` (`turn`: `Stop`, `StopFailure`, next prompt) | `session_id` from hook input |
| Cursor hooks | `sessionStart` | `sessionEnd` | `conversation_id` |
| `skry run` | before spawn | child exit | `--agent` |
| `skry session start/end` | manual | manual | `--agent` |
| `skry watch` | first file event | quiet period (default 45 s) | `--agent` or `watch` |

A Claude Code session spans many turns. `hooks.granularity` chooses what a
Skry session is: `session` (default: `SessionStart` to `SessionEnd`) or `turn`
(`UserPromptSubmit` to `Stop`/`StopFailure`, or the next prompt when the user
interrupted; one score per task at the cost of a check run per turn).

**Hook sessions** follow the [capture design](designs/capture.md) (§5): the
hook writes the snapshot and a `sessions` row and exits; a detached worker,
one per repository and holding a heartbeat lock row, checks `s0` and `s1` in
**detached worktrees**. With hooks the agent edits within seconds of
`SessionStart`, so a live-tree baseline would race the agent; both sides run in
the same kind of environment instead. Consecutive sessions still chain: a
tree already checked in a worktree with the same toolchain is answered by the
check cache (§5.4, [ADR-0014](adr/0014-caches-outside-the-checkout.md)).
Checks that cannot run in a worktree (they need a gitignored `.env` or
generated code) give `score = NULL` with `score_status = 'checks-unrunnable'`,
never a clean 100, and `skry doctor` points to `skry watch`. An agent session
that never ended is closed as `abandoned` after two idle hours; a late event
for it opens a continuation session.

**Live-tree sessions** (`skry watch`, `skry run`, `skry session start/end`)
check the live tree, the same environment the final checks use. To keep
their baselines cheap and uncontaminated:
- consecutive sessions chain — a session's final state (snapshot + results) is
  the next session's baseline, so `skry watch` never re-checks between
  sessions, and a session that starts while the previous one is still
  finalizing waits for that final state instead of reusing a stale baseline;
- the content-addressed cache (§5.4) answers any baseline whose tree was
  already checked;
- a session's end state is snapshotted the moment it ends, even when its
  finalization has to queue behind the previous one, and every snapshot
  records the file-event count it was taken at. If files changed while its
  checks ran on the live tree (the next session already editing), those
  results may describe the newer edits, so the snapshot is re-checked in a
  detached worktree and only those results are scored and chained.

Snapshots seed the temporary index from the real index (`git rev-parse
--git-path index`, keeping its modification time and dropping
assume-unchanged marks), so `git add -A` re-hashes only files whose stat data
changed instead of the whole tree. Snapshot commits use a fixed `skry`
identity, so they work on machines with no git identity configured.

### 5.3 Effort capture: transcripts, OTLP, adapters (`src/capture`)
All sources normalise into one model ([ADR-0004](adr/0004-layered-session-capture.md)):

```ts
interface AgentUsage {
  source: "claude-code-transcript" | "claude-code-otel" | "codex" | "gemini" |
          "cursor-hooks" | "aider" | "manual" | "diff-estimate";
  agentSessionId: string | null;   // the agent's own id
  model: string | null;            // dominant model by output tokens
  inputTokens: number | null; outputTokens: number | null;   // null: not reported (Cursor)
  cacheReadTokens: number | null; cacheWriteTokens: number | null;
  costUsd: number | null;          // null when not derivable — never invented
  costSource: "reported" | "priced" | null;
  toolCalls: ToolCallStat[];       // name, count, errors, total duration
  startedAt: string | null; endedAt: string | null; activeMs: number | null;
  parseStats: ParseStats | null;   // lines read, malformed, oversize, skipped by type
}
```

| Source | Location / transport | What it yields | Notes |
|---|---|---|---|
| Claude Code transcript | `~/.claude/projects/<cwd-slug>/<session_id>.jsonl` (+ `<id>/subagents/*.jsonl`) | per-request usage, model, tool_use / tool_result, timestamps | One API response is split across several lines that **repeat the same `message.id` and `usage`** — usage is de-duplicated by `message.id` or it is double-counted. Subagent transcripts are included. |
| Claude Code OTLP | `POST /v1/logs`, `/v1/metrics` on `127.0.0.1:14318`, `http/json` only; a per-user store keyed by `session.id` | `api_request` (`cost_usd_micros`/`cost_usd`, tokens, `request_id`) and `tool_result` events; `claude_code.cost.usage` / `token.usage` sums | Cost is Claude Code's own (`costSource: "reported"`), used when the events cover every request of the window ([capture design](designs/capture.md) §7.1). `skry hooks install --otel` writes the exporter variables into user settings, the only non-managed settings file Claude Code reads them from. |
| Codex CLI | `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl` (default `~/.codex`) | `token_usage_record` (per response: `usage`, `response_id`, `model`), else `token_count` events (`last_token_usage`; `total_token_usage` is cumulative); `function_call` / `custom_tool_call` / `local_shell_call` / `web_search_call` / `tool_search_call` items; `session_meta.cwd`, `turn_context.model` | Totals summed from per-response usage, never from cumulative snapshots; a `token_count` that repeats an unchanged total (a rate-limit update) is not counted again. `input_tokens` includes cached and cache-write input, which are split out. Only rollouts whose `cwd` is inside the repository count. Rollouts record no tool result or duration, so tool calls are counts only. No cost. |
| Gemini CLI | `~/.gemini/tmp/<project>/chats/session-*.jsonl` and `chats/<parent>/*.jsonl` (legacy `.json`); `<project>` is a slug with a `.project_root` marker, or the SHA-256 of the project path | per-message `tokens {input, output, cached, thoughts, tool, total}`, `toolCalls[] {name, status}`, `model` | JSONL is replayed: a record with the same message `id` replaces the earlier one, `{"$set":…}` updates metadata (and a `messages` list replaces them all), `{"$rewindTo": id}` truncates, `{"$patch":…}` removes and reorders. Input excludes `cached`; output includes `thoughts`. No cost. |
| Cursor | `.cursor/hooks.json` → `skry hook cursor <event>` | `sessionStart`/`sessionEnd` boundaries, `postToolUse`/`postToolUseFailure` tool name + duration (ms), de-duplicated by `tool_use_id` | Tool calls are added to the open session as hooks arrive (a user interrupt is not a tool error). Cursor does not expose token usage locally; tokens/cost stay `null` (not estimated) and the UI says so. |
| Aider | `<repo>/.aider.chat.history.md` (or `--chat-history-file`, `AIDER_CHAT_HISTORY_FILE`) | per-message `Tokens: N sent[, N cache write][, N cache hit], M received.` and `Cost: $a message, $b session.` (same line, or the next when both cache counts show), runs delimited by `# aider chat started at …`, model from `Model:` / `Main model:` | Handles `950`, `1.2k`, `12k` and `1,234` forms (counts are rounded as printed). The cost is the sum of message costs (`reported`); a run without cost lines has no cost. The history and Aider's own files are excluded from snapshots. |

Cost for a session, in order: reported (complete OTLP for the window, else
Aider's own session cost) > priced (transcript tokens × the pricing table) >
manual tokens > `null` for a session an agent reader identified > a diff
estimate only for sessions no agent reader identified. Token counts prefer the
transcript (complete) over OTLP. The `cost_source` column makes the provenance
visible in every view ([capture design](designs/capture.md) §9).

Codex, Gemini and Aider usage is attached by `skry run --agent <name>`, which
records the agent's session files and offsets before the run and reads what
the run added; nothing is attached by time overlap. `skry ingest <agent>
--session <id> [file]` attaches one agent session to a session recorded
another way, chosen by the user (`--dry-run` lists them).

Pricing (`src/capture/pricing.ts`) is a dated table per Claude API model id
with input, 5-minute and 1-hour cache-write, cache-read and output rates, plus
the published modifiers (Claude Haiku 5.5's long-prompt rates, fast mode, the
1.1x US-only inference multiplier). Each response is priced on its own; an
unknown model, service tier, speed or inference region yields `costUsd: null`
rather than a guess. `sessions.tokens` is the sum of the four token counts of
the preferred source.

### 5.4 Check engine (`src/checks`)
- **Detection** finds test / type / lint commands per ecosystem (JS/TS:
  vitest, jest, tsc, eslint; Python: pytest, mypy, ruff; Go: `go test`,
  `go vet`; Rust: `cargo test`, `cargo clippy`), overridable in config.
- **Execution** ([ADR-0005](adr/0005-check-execution-pool-and-sandbox.md)): an
  async pool runs the detected checks concurrently (default concurrency
  `min(3, cpus-1)`), each with a timeout, an output cap (10 MiB, tail-kept),
  process-tree kill on timeout/cancel, and an `AbortSignal` wired to Ctrl+C.
  Commands are spawned **without a shell** (argv arrays, Windows `.cmd` shims
  resolved explicitly), with an **environment allow-list** (PATH, HOME, locale,
  toolchain variables; secrets such as `*_TOKEN`, `*_KEY`, `AWS_*`,
  `ANTHROPIC_API_KEY` removed unless allow-listed in config). Optional
  OS-level network isolation where the platform provides it (Linux
  `unshare -n`, macOS `sandbox-exec`) via `checks.sandbox.network: "deny"`.
- **Parsing**: pure functions `(output, exitCode) → {passed, failed, total,
  coverage_pct, unparsed?}`; counts read by name, never by position. A JS
  project's test output is read as Vitest, Jest or `node --test` (spec or TAP,
  directly or through `npm test`), adding up every summary found; Python's as
  pytest. Skipped and todo tests are not part of the total. A suite that fails
  to load (Jest "Test suite failed to run", a Vitest failed suite, a pytest
  setup error) is one failure next to the tests that ran, those of any runner
  in the same output; when no test ran at all the run produced no results. Test output that matches no format is
  **unparsed**, never 0/0: it is stored with `checks.unparsed = 1` and scored
  as missing data (an unparsed baseline, or a final run that exited 0, skips
  the test rules). A final run that **failed without results** (unparsed
  output from a failing command, or a summary of zero tests from a command
  that exited non-zero; the exit code is stored in `checks.exit_code`) is a
  build break after any baseline that had tests, and CI's clean-baseline mode
  compares it against at least one passing test, never 0/0. A non-zero exit
  keeps one synthetic failure in the stored counts, so a crashed runner never
  looks clean. The CLI, the CI report and the dashboard say when the output
  was not recognised. Real runner output is kept as fixtures in
  `test/fixtures/parsers/`.
- **Cache and incremental** ([ADR-0006](adr/0006-content-addressed-check-cache.md),
  amended by [ADR-0014](adr/0014-caches-outside-the-checkout.md)): results
  are cached under `sha256(tree, kind, argv, toolchain, env)` in a per-user
  cache directory outside the checkout, so `watch` re-baselines and bisect
  revisits are free. Results are stored only if the tree is unchanged after
  the run (and, in `watch`, only if no file changed during it). The key also
  covers out-of-repository sources the checks import (linked packages,
  editable installs). A failing cache never fails a check run. The cache is
  off in CI and with `--no-cache`. Tool caches Skry invokes directly
  (`tsbuildinfo`, Ruff, mypy, jest, pytest) are redirected outside the
  checkout, or disabled in CI; repository scripts such as `npm test` run as
  written. Ruff's own cache provides incremental lint.

### 5.5 Scoring, regressions, bisection (`src/scoring`, `src/bisect`)
Score = clamp(0, 100, `base` + Σ adjustments), adjustments from test
regressions (green→red, when the suite did not shrink), new failures, build
break (suite produced zero results after a passing baseline, or failed
without results after any baseline with tests), coverage delta,
type-error delta and lint-error delta; weights in `.skry/config.json`.
Breakdown items are sorted for determinism. Regressions are attributed to the
most plausible file and first hunk in the session diff (test files for test
regressions, source files otherwise).

Severities: a build break is **critical**, and so are regressed tests when at
least half of the baseline's passing tests now fail (at least one: the change
broke the suite, not a test); fewer regressed tests and new failures are
**high**; added type errors **medium**; added lint errors **low**. The CI gate
fails on any critical regression whatever the score (§5.9).

Bisection binary-searches `good..bad` commits in a **detached worktree** (the
user's checkout is never touched), re-running only the regressed check kind,
with retries to absorb flaky tests. Probes ≤ ⌈log₂ n⌉ + 1.

### 5.6 Storage (`src/db`)
SQLite (WAL, foreign keys) in `.skry/skry.db` via Node's built-in `node:sqlite`
([ADR-0003](adr/0003-local-storage-sqlite.md), driver per
[ADR-0013](adr/0013-node-sqlite-driver.md)) — no native dependency to compile. Schema v4 is
the base tables plus `checks.cached` (the check cache itself is a separate
database in the user cache directory, ADR-0014). Schema v5 adds the capture
tables `agent_usage`, `tool_calls`, `capture_events`, `capture_worker` and the
hook and provenance columns on `sessions` ([capture design](designs/capture.md)
§8). Schema v6 adds `checks.unparsed` (test output no parser recognised,
§5.4) and `checks.exit_code` (NULL on older rows: unknown). `sync_state` arrives with Skry Cloud (§5.10).
Migrations are forward-only, run inside one transaction on open, and test the
actual table shape (`PRAGMA table_info`) rather than trusting the stored
`meta.schema_version`, so they are idempotent even on databases whose version
row is missing or stale.

All per-repository paths (database, config, active-session file, caches) come
from one resolver, `dataDir()` in `src/db/paths.ts`, which performs the
`.agentlens/` → `.skry/` migration ([ADR-0002](adr/0002-rename-to-skry.md))
before anything is read. Under a lock file inside `.agentlens/`, it checkpoints
the WAL, renames `agentlens.db` → `skry.db` *inside* the legacy directory, then
renames the directory — the single atomic commit point, so a concurrent process
sees either the complete old layout or the complete new one. If a file is held
open (an old AgentLens process on Windows), nothing is copied: the legacy
directory is used in place and the move completes on a later run. If both
directories exist, `.skry/` wins with a one-time warning.

### 5.7 Dashboard (`dashboard/`)
React + Vite SPA with three data modes behind one `DataSource` interface:
`local` (served by `skry dashboard` from the CLI's own HTTP server, reading the
local DB), `demo` (deterministic synthetic data, no backend — the public demo)
and `cloud` (Supabase client with the signed-in user's JWT; RLS decides what
is visible). Views degrade honestly when a mode lacks data (Cloud never has
diffs because source is never uploaded).

The session view draws each session as a particle-detector event display
(`dashboard/src/event/`): changed files are tracks, the test, type and lint
checks are detector layers, and regressions light the outer chambers (copper
for low and medium severity, red for high and critical). A static SVG renders
first; a three.js view replaces it after its first frame. The public site
(`site/`, Astro) reuses the same module for its hero, and one Vercel project
serves the site at `/` and the demo build at `/app/`
([ADR-0015](adr/0015-site-event-display-one-deployment.md)).

### 5.8 LLM judge (`src/judge`)
Opt-in qualitative scoring (readability, scope discipline, task match) with a
provider abstraction (Anthropic, any OpenAI-compatible endpoint incl. local
Ollama, deterministic mock), response cache keyed by diff + prompt + model,
strict JSON validation with one corrective retry, and a calibration command
that reports agreement against hand-labelled fixtures. Judge scores are stored
separately and never change the deterministic score.

### 5.9 CI mode (`src/ci`)
`skry ci` scores HEAD against the merge base inside a temporary worktree,
prints/posts a sticky PR comment, and exits non-zero when the score is below
`--min-score` or a critical regression exists. `skry ci init` writes a
workflow that pins the `skry` package (not an unscoped name).

### 5.10 Skry Cloud (`cloud/`)
Optional, self-hostable ([ADR-0007](adr/0007-cloud-vercel-supabase.md),
[ADR-0008](adr/0008-summaries-only-sync.md),
[ADR-0009](adr/0009-rate-limiting-and-idempotency-in-postgres.md)).

**Push client** (`skry push`, `src/cloud/`): selects ended local sessions
whose summary hash differs from `sync_state` for this endpoint, maps them to
`CloudSessionSummary` (scores, check counts, diff *statistics*, effort, agent,
model, timestamps, regression descriptions without file paths), applies the
redaction policy, sends batches of ≤ 50 sessions and < 1 MiB with an
`Idempotency-Key` derived from the batch's ids and summary hashes, retries
timeouts/408/409/429/5xx (five attempts) with exponential backoff + full
jitter honouring `Retry-After`, and records acknowledged hashes. Rejected
sessions are reported and not recorded. Never sent: patches, raw check
output, file paths, repo paths, commit SHAs, branch names (Skry does not
record them). Task text is dropped by default; the user config can send it
scrubbed (`redact`) or as a keyed hash; agent and model names can be hashed or
dropped. Endpoint and key come from `SKRY_CLOUD_URL`/`SKRY_CLOUD_KEY` or the
user config file only; a repository's `.skry/config.json` may only tighten
redaction (`cloud.redact`).

*Amended 2026-12-18 (implementation):* batches are ≤ 50 rather than ≤ 100 so a
batch matches the load-test unit (§9) and stays far below the body limit; the
`cloud.include.task` switch became the per-field redaction policy above.

**Ingestion API** (Vercel Function, Node runtime, `POST /api/v1/ingest`):
1. Reject bodies > 1 MiB; parse; validate with a strict schema (unknown keys
   rejected, numeric bounds).
2. Authenticate `Authorization: Bearer skry_<prefix>_<secret>`: look up the
   row by public prefix, compare `sha256(secret)` in constant time; revoked
   keys fail.
3. Rate limit per key with a Postgres token bucket (atomic `INSERT … ON
   CONFLICT DO UPDATE … RETURNING`); 429 + `Retry-After` when empty.
4. Idempotency: `(org_id, idempotency_key)` receipt table; a replay returns the
   stored response without re-writing; the same key with a different body is
   a 422, and one still running a 409.

Step 3 runs in `ingest_admit` and steps 4 to 6 in `ingest_write`, two SQL
functions called as two transactions, so a request costs two database round
trips after the key lookup. (They were one function, `ingest_batch`, until a
load test of the deployed API showed that holding the bucket's row lock while
the batch was written ran every request of a key one at a time; see the
ADR-0009 amendment of 2026-12-19.) Sessions that fail validation are
returned in `rejected[]` while the valid ones in the batch are stored.

Read endpoints (`GET /api/v1/orgs`, `sessions`, `session`, `stats`) call
`SECURITY INVOKER` SQL functions with the caller's Supabase access token (or
none, for public demo orgs), so RLS decides what is visible; a missing org
and a forbidden one both answer 404. API keys cannot read.
5. Upsert sessions `ON CONFLICT (org_id, id) DO UPDATE … WHERE content_hash IS
   DISTINCT FROM excluded.content_hash` — retried or overlapping batches are
   harmless.
6. Respond `{accepted, unchanged, rejected[]}`; errors and traces go to Sentry.

**Database**: `orgs`, `org_members`, `api_keys` (prefix + hash only),
`cloud_sessions`, `ingest_receipts`, `rate_limit_buckets`. RLS on every table;
members read their orgs' sessions; only the service role writes sessions; API
keys are created through a `SECURITY DEFINER` RPC, executable by the service
role only (`cloud/scripts/admin.ts`), that returns the plaintext once.
Retention: a daily `pg_cron` job deletes sessions older than the org's
`retention_days` (default 90) and receipts older than 7 days.

**Org dashboard**: the same dashboard build in `cloud` mode
(`VITE_DATA_SOURCE=cloud`, served by the Cloud deployment at `/app`), Supabase
Auth (email magic link), plus a public read-only demo org.

*Amended 2026-12-18:* the demo org holds the dashboard demo's 36 synthetic
sessions, labelled "Synthetic:" and sent through the real ingest API by
`cloud/scripts/seed-demo.ts` with the real push mapping and client, instead of
`skry push` runs of this repository: anything public must be clearly
synthetic and must not carry anyone's real work, and the same data as the
site's demo makes the two directly comparable.

## 6. Data model

### 6.1 Local (SQLite, schema v5)

| Table | Key columns | Notes |
|---|---|---|
| `sessions` | id, repo_path, agent_name, started_at, ended_at, git_base_sha, git_head_sha, score, tokens, cost_usd, cost_estimated, notes, task; v5: score_status, cost_source, agent_session_id, capture_source, capture_state, capture_attempts, transcript_path, s0_sha, s1_sha, turn_index, ended_reason, overlapped | `agent_session_id` repeats across turns and resumes; at most one open hook session per (source, agent session) |
| `diffs` | session_id, files_changed, lines_added, lines_removed, patch | patch stays local forever |
| `checks` | session_id, kind, phase, passed, failed, total, coverage_pct, runtime_ms, raw_output, cached (v4) | |
| `regressions` | session_id, description, file, hunk, severity | |
| `judge_scores` | session_id, dimension, score, confidence, rationale | |
| `agent_usage` | session_id, source, agent_session_id, model, input/output/cache tokens, cost_usd, cost_source, started/ended, active_ms, parse statistics | v5; one row per source and agent session |
| `tool_calls` | session_id, source, tool_name, calls, errors, total_ms | v5; aggregated, no arguments |
| `capture_events` | id, source, agent_session_id, event, received_at | v5; hook audit trail and activity signal, newest 10,000 kept |
| `capture_worker` | owner, pid, heartbeat_at | v5; the single per-repository worker lock row |
| `check_cache` | key, kind, result_json, created_at, last_used_at | separate file in the user cache directory, not `.skry/` ([ADR-0014](adr/0014-caches-outside-the-checkout.md)); LRU-pruned at 500 |
| `sync_state` | session_id, endpoint, content_hash, pushed_at | with Skry Cloud; one cursor per endpoint, so pushing to a second deployment starts from nothing. Created with the base schema (no version bump) |

### 6.2 Cloud (Postgres)
`cloud_sessions(org_id, id, agent_name, model, started_at, ended_at, score,
score_status, score_breakdown jsonb, checks jsonb, files_changed,
lines_added, lines_removed, tokens, cost_usd, cost_source, usage jsonb,
tool_calls jsonb, regressions jsonb, regressions_count, task_redacted,
repo_fingerprint, content_hash, ingested_at, updated_at)`; primary key
`(org_id, id)`; index `(org_id, started_at desc)`. Diff statistics, tokens and
cost are columns rather than JSON (amended 2026-12-18) because the session
list sorts and the overview aggregates on them. Schema in
`cloud/supabase/migrations/`.
`repo_fingerprint` is `sha256` of the normalised remote URL so sessions can be
grouped by repository without storing its name.

## 7. Key flows

**Claude Code session with hooks** ([capture design](designs/capture.md) §5)
1. `SessionStart` → `skry hook claude-code SessionStart --scope S` copies an
   allow-list of input fields, writes `s0`, inserts the session row in one
   `BEGIN IMMEDIATE` transaction, starts `skry internal drain` detached and
   exits. It never waits for a lock or a check run.
2. The worker (one per repository, heartbeat lock row) checks `s0` in a
   detached worktree, or takes it from the check cache.
3. `SessionEnd` → the hook writes `s1`, marks the row `pending`, starts the
   worker and exits. The worker checks `s1`, scores, reads the transcript (and
   OTLP rows, when present) for usage and tool calls, and resolves cost.

**Push**: `skry push` → select changed sessions → redact → batch → POST with
Idempotency-Key → on 2xx mark `sync_state`; on 429/5xx back off; on 4xx
report the rejected ids and stop (never loop on a client error).

## 8. Failure modes

| Failure | Effect | Handling |
|---|---|---|
| Test command hangs | Session never finalises | Per-check timeout (default 5 min) → process-tree kill → check recorded as timed-out failure |
| User hits Ctrl+C mid-check | Orphaned children | AbortSignal → kill tree → partial session marked `aborted`, no score |
| Agent crashes, no `SessionEnd` | Dangling hook session | Closed as `abandoned` when another agent session starts after two idle hours, or by `skry doctor --repair`; a late event opens a continuation session |
| Transcript missing or still being written | No usage | Worker waits for the file to stop growing; falls back to OTLP, else cost `null`; `cost_source` says which |
| Transcript format drift | Wrong numbers | Strict per-line shapes; unknown line types skipped and counted; parse statistics in `skry doctor`; contract tests on generated fixtures |
| Two Skry processes write the DB | `SQLITE_BUSY` | WAL + `busy_timeout`; hook sessions drained by one worker per repository (heartbeat lock row) |
| Capture worker dies mid-session | Session never scored | Row left as it was and resumed by the next worker; after 3 attempts `capture-failed`, listed by `skry doctor` |
| Checks cannot run in a worktree (need gitignored inputs) | A misleading score | `score = NULL`, `checks-unrunnable`; a kind whose baseline timed out is left out (`partial`) |
| Worktree cleanup follows a linked `node_modules` and deletes the real one | Data loss in the user's checkout | Links are removed with `unlink` before the worktree is deleted; integration test asserts the source directory survives on all three OSes |
| Linked dependencies point back into the checkout (workspace packages in `node_modules`, `pip install -e .`) | Worktree baselines and bisect probes test the checkout's current code, hiding regressions | Workspace links are re-pointed at the worktree's own packages; editable-install import roots inside the repository are mapped to the worktree and put first on `PYTHONPATH`. Non-editable installs of the project itself still shadow `src/` layouts: documented limitation |
| Ctrl+C in `skry watch` | Open session lost, or checks cancelled under a graceful shutdown | First Ctrl+C finishes and scores the open session; a second one cancels running checks and exits. Cancellation is per run, never sticky |
| Hook throws | Agent shows a hook error | Hook entry catches everything, logs to `.skry/logs/hooks.log`, always exits 0 |
| OTLP payload malformed or huge | Receiver DoS | 4 MiB body limit, 400 on decode failure, bound to 127.0.0.1 |
| `.agentlens` → `.skry` rename across devices | Migration fails | Fallback copy + verify + keep source, then warn |
| Cloud unreachable | Push fails | Local data unaffected; retry with backoff; state only advances on 2xx |
| Duplicate/overlapping batches | Double counting | Idempotency receipts + content-hash upsert |
| Supabase outage | Ingest 5xx | Client retries; API returns 503 with `Retry-After`; Sentry alert |
| Leaked API key | Unauthorised writes to one org | Keys are per-org, revocable, hashed at rest; rate limit caps blast radius |

## 9. Performance budgets

Measured by committed benchmarks (`bench/`, results in `bench/results/`) on
the CI runner and the reference laptop; a budget that is not met is reported
as such, not silently relaxed.

| Path | Budget | How measured |
|---|---|---|
| `skry hook <event>` wall time (hook returns to agent) | p95 ≤ 250 ms (Node cold start dominated) | `bench/hook.bench.ts`, 50 runs |
| Transcript ingest throughput | ≥ 20 MB/s single core | `bench/ingest.bench.ts` on a generated 50 MB transcript |
| `computeScore` + `detectRegressions` | p95 ≤ 2 ms per session (1 MiB patch) | `bench/scoring.bench.ts`, 10k iterations |
| Bisection on a 1,000-commit repo | ≤ 11 probes; wall time reported | `bench/bisect.bench.ts` with a generated repo |
| Dashboard `/api/sessions` with 10k sessions, any page the API accepts (default 100 rows, at most 500) | p95 ≤ 50 ms | `bench/api.bench.ts`, three list shapes |
| `git` snapshot at a session boundary | inside the hook budget | `bench/snapshot.bench.ts`, 1k/10k/50k files, seeded and unseeded |
| Cloud ingest, 50-session batch | p95 ≤ 800 ms at 10 req/s sustained | k6 (`cloud/load/ingest.k6.js`), results committed |

Status (December 2026, `bench/README.md`): the hook budget is met on the Linux
CI runner for every event (p95 64–143 ms at 1,000 files) and on Windows for
events that only record (p95 155 ms), but **missed on Windows for session
boundaries** (p95 437–474 ms), where Node and git process start-up dominate.
Transcript ingest is met: the slowest of 10 reads of a generated 50 MB
transcript ran at 281.9 MB/s (median 335.6 MB/s) on the Windows laptop.
The Cloud ingest budget is **missed on the reference instance** (Supabase free
tier): p95 13.3 s, median 1.04 s, 3.7% failed at 10 requests/s of 50 sessions
from a US runner to Mumbai. The run first exposed a defect, per-key
serialisation on the rate-limit row (64% failed before the fix, ADR-0009
amendment of 2026-12-19); what remains is the free tier's burstable CPU
running out under sustained ingest (`site/src/content/docs/cloud.md`, *Load
test*).

## 10. Security and threat model

Assets: source code and patches (local only), check output (local only),
session summaries (local; cloud when pushed), API keys, org membership.

| # | Boundary | Threat (STRIDE) | Mitigation |
|---|---|---|---|
| T1 | TB2 | Child test process reads developer secrets from env (I) | Closed name allow-list; credential-looking names *and values* (URL user-info, vendor token formats, keys, JWTs) withheld; property-tested |
| T1b | TB2 | Repository config (editable by a PR) widens the env allow-list (E) | Repo `checks.env.allow` only extends non-credential names and values stay screened; trusted allow-listing only via `SKRY_CHECKS_ENV_ALLOW`; `skry ci` ignores the working tree's list and reads the base commit's; repo timeouts/concurrency clamped |
| T1e | TB2 | A branch commits a forged result cache, database or tool cache (`.tsbuildinfo`, `.ruff_cache`, …) so its failures read as passes; a PR edits `.skry/config.json` to zero penalties or lower the gate (T) | Result cache lives outside the checkout and is off in CI; tool caches Skry invokes are redirected outside the checkout or disabled in CI; `skry ci` reads every config setting from the base commit (HEAD's committed config without a base only for protected-branch builds, defaults otherwise or if the base is missing; the working tree only with `--working-tree-config`, refused in CI); regression test with a poisoned cache, database and config ([ADR-0014](adr/0014-caches-outside-the-checkout.md)). Residual: a PR's own test scripts (and caches they read) are PR code — see T2 |
| T1c | TB2 | Repository shadows a toolchain binary (`npm.cmd`, `python.exe`) (E) | Executables resolved from absolute PATH entries outside the repo, lexically and after realpath; canonical file executed; Windows `NoDefaultCurrentDirectoryInExePath`; reaper tools by absolute System32 path |
| T1d | TB2 | Check leaves processes running past its timeout (D) | Process-group kill on POSIX; on Windows the tree is rebuilt from ParentProcessId (orphans included, PID reuse guarded by creation time); stdio destroyed after a grace period so a run always settles |
| T2 | TB2 | Malicious repo's tests run arbitrary code (E) | Inherent — Skry runs *your* commands, exactly as `npm test` would. Documented; optional network deny; never run checks on untrusted PRs without the CI sandbox (`pull_request` not `pull_request_target`) |
| T3 | TB2 | Shell injection via detected command strings, or via the agent command `skry run` wraps (T) | No shell; argv arrays; config commands parsed into argv, not passed to a shell; `skry run` starts the agent argv-only (Windows `.cmd` shims resolved and escaped by cross-spawn), tested with `&`, quotes and spaces |
| T4 | TB3 | Any website reads `localhost:4319/api/*` (I) | No CORS headers; `Host` must be `localhost`/`127.0.0.1:<port>` (DNS-rebinding guard); bound to 127.0.0.1 |
| T5 | TB3 | Path traversal from static server (I) | Decoded path, NUL rejected, `path.relative` containment |
| T6 | TB1 | Forged hook/OTLP input (S/T) | Local-only listener (`Host` check, JSON content type only, 4 MiB); hook input reduced to an allow-list of fields before logging or storage, so prompts and emails never persist; transcript paths must resolve under the Claude config directory (`$CLAUDE_CONFIG_DIR` or `~/.claude`) |
| T6b | TB1 | A cloned repository makes a user-scope hook run its checks (E) | The hook command carries its scope; user-scope hooks act only in repositories on an enrolment list outside the checkout ([capture design](designs/capture.md) §4.1) |
| T7 | TB4 | Source code leaves the machine (I) | Summaries-only schema enforced by the server (unknown keys rejected) and the client; redaction; `--dry-run` shows exactly what would be sent |
| T8 | TB4 | API key theft from DB dump (I) | Only `sha256(secret)` + public prefix stored; constant-time compare |
| T9 | TB4 | Ingest flooding (D) | Per-key token bucket, body limit, batch cap, Vercel platform DDoS protection |
| T10 | TB5 | Cross-org data access (I) | RLS on every table, tested with per-role SQL tests; service role key only server-side |
| T11 | Supply chain | Compromised publish (T) | npm trusted publishing (OIDC, no long-lived token) with provenance; SBOM; lockfile; `npm audit` + CodeQL in CI |
| T12 | Git | Skry corrupts repo state (T) | Temp index file for snapshots, detached worktrees for bisect/CI, never writes refs |

## 11. Observability

- **Local**: `--verbose` / `SKRY_LOG=debug` structured logs to stderr;
  `.skry/logs/hooks.log` (rotated at 1 MiB) for hook/OTLP activity because
  hooks have no visible terminal; `skry doctor` reports detection, hook
  installation, DB schema version, last capture per source.
- **Cloud**: Sentry for the API (errors + traces, release tagged with the git
  SHA) and the dashboard (errors only, no session replay of org data), loaded
  only when a DSN is set and with all personal-data collection off; structured
  JSON logs per request (`request_id`, org id, batch size, accepted, latency);
  `GET /api/v1/health` checks DB reachability.

## 12. Testing strategy

| Layer | Tooling | Gate |
|---|---|---|
| Unit | Vitest | every PR |
| Property | fast-check: score bounds/monotonicity/determinism, parsers total on arbitrary input, migration idempotence | every PR |
| Contract | Generated fixtures (seeded generator, expected `AgentUsage` alongside) for each capture source; no real transcripts are committed | every PR |
| Integration | Real git repos in temp dirs; real child processes (timeouts, kill, env scrub) | every PR, 3 OS |
| E2E | Playwright against the built dashboard (demo + local server) | every PR |
| Mutation | Stryker on `src/scoring`, `src/checks/parsers`, `src/capture` | weekly + on demand; score in README |
| Load | k6 against Skry Cloud | manual/release; results committed |
| Cloud SQL | Migrations applied to PGlite (RLS, roles, grants as each role) and, for concurrency, a real PostgreSQL 17 started by the tests | every PR |
| Benchmarks | `bench/` | manual/release; results committed |
| Coverage | V8 coverage, thresholds enforced in CI | every PR |

Matrix: Ubuntu, macOS, Windows × Node 22, 24, 26.

## 13. Release strategy

- **Versioning**: SemVer via Changesets; every user-visible PR carries a
  changeset; `CHANGELOG.md` is generated.
- **Publishing**: GitHub Actions on `main` opens a "Version Packages" PR;
  merging it publishes `skry` to npm with **trusted publishing** (OIDC) and
  provenance attestations ([ADR-0011](adr/0011-release-changesets-trusted-publishing.md)),
  attaches a CycloneDX SBOM to the GitHub Release.
- **Compatibility**: CLI flags, config keys and the public library API
  (`skry` exports, API report checked in CI) follow SemVer; DB migrations are
  forward-only and automatic.
- **Cloud**: Vercel preview per PR, production on merge; SQL migrations are
  additive and applied before the code that needs them; rollback = Vercel
  instant rollback (schema stays compatible one version back).

## 14. Alternatives (summary)

Each is detailed in its ADR.
- Keep the AgentLens npm name → impossible (owned by another publisher).
- `better-sqlite3` instead of `node:sqlite` → no version installs cleanly on
  Windows across npm 10 and npm 11 (ADR-0013).
- Capture only via git diffs → cannot see tokens, cost, tool calls.
- Docker sandbox for checks → heavy, unavailable on many dev machines; the
  env allow-list + optional OS network isolation covers the realistic threats.
- Redis/Upstash for rate limiting → extra vendor; Postgres bucket is enough at
  this scale and keeps self-hosting to two services.
- Keep the 3D robot landing → could not reach a premium bar; replaced with a
  product-first page that runs the real scoring engine in the browser, led by
  an event display of real session data (ADR-0010, superseded by ADR-0015).

## 15. Risks and open questions

- Agent record formats are undocumented or change often (Claude Code
  transcripts, Gemini JSONL). Mitigation: tolerant parsers, contract fixtures,
  `skry doctor` surfaces unknown-line counts.
- OTLP sees only requests made while `skry otel serve` ran; reported cost is
  used only when its events cover every request in the window, else the
  transcript is priced. The transcript carries Claude Code's cost only as a
  running session total with no timestamp (`cost-state` lines), which cannot
  be limited to a session's window, so it is not used (capture design §6).
- Pricing tables go stale. Mitigation: dated table, `cost_source` shown, OTLP
  reported cost preferred.
- Windows process-tree kill and `.cmd` shim resolution are subtle; covered by
  Windows CI integration tests.
- Supabase's built-in email sender is rate-limited on the free tier, which
  limits magic-link sign-ups on the public deployment; self-hosters configure
  their own SMTP. The public demo org needs no sign-in.
- Per-turn granularity multiplies check runs; it is opt-in and relies on the
  cache for unchanged trees.
