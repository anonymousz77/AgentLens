---
"skry": major
---

First stable release of Skry (formerly AgentLens): quality scoring and observability for AI coding-agent sessions.

- Snapshots a repository before and after an agent session, runs the project's own tests, type checker and linter (vitest, jest, pytest, tsc, eslint, mypy, ruff), and computes a deterministic 0-100 score with an itemised breakdown and attributed regressions.
- Local-first: sessions live in SQLite under `.skry/`; the dashboard binds to localhost. Existing `.agentlens/` data is migrated automatically.
- Concurrent, sandboxed check execution (no shell, scrubbed environment, process-tree kill) and a content-addressed result cache that lives outside the checkout and is disabled in CI.
- Records sessions on its own: `skry hooks install` adds Claude Code or Cursor hooks (`--agent claude-code`, the default, or `--agent cursor`) that snapshot the working tree (including uncommitted and untracked files) at the session's start and end, with per-session or per-turn granularity; Codex, Gemini CLI and Aider sessions are recorded by wrapping the command with `skry run --agent`. Scoring runs in a detached background worker, so the hook itself only snapshots and records: in a 1,000-file repository its p95 on a Linux GitHub runner is 64-143 ms against a 250 ms budget, while on a Windows laptop the session-start and session-end hooks miss the budget (p95 about 440-470 ms, process start-up and git dominate; see `bench/README.md`).
- Real tokens, models, tool calls and cost: read from Claude Code transcripts and priced at published rates, taken from Claude Code's own OpenTelemetry cost (`skry otel serve`, a local OTLP/HTTP receiver), or read from Codex rollouts, Gemini CLI chats and Aider's history (`skry run --agent`, `skry ingest`). Every cost records where it came from; an unknown cost stays unknown.
- Skry Cloud (optional, self-hosted): `skry push` sends redacted session summaries, never code or prompts, to a Vercel + Supabase API with hashed keys, row-level security, rate limits and idempotent batches, and a shared org dashboard.
- `skry ci` gates pull requests using the scoring configuration of the base commit, with an optional sticky PR comment.
- `skry bisect` finds the commit that introduced a regression in O(log n) probes; `skry compare` compares agents statistically.
- Typed library API: `import { computeScore, detectRegressions, selectParsers, bisectFirstBad } from "skry"`, covered by SemVer and an API report checked in CI.
- Releases are built by the `Release` GitHub Actions workflow: it attaches a CycloneDX SBOM to the GitHub Release and, once npm trusted publishing is set up for the package, publishes to npm with provenance.
- Fixed before the first release: a top-level `tests/` directory was not recognised as test files when attributing regressions; a crashed `tsc` was scored as a clean type check; vitest runs with failures (`1 failed | 4 passed (5)`) were recorded as a single failure, and skipped and todo tests are now handled.
