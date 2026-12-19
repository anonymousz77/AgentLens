# skry

All notable changes to this project are documented here. Entries for released versions are generated from changesets (see [CONTRIBUTING.md](CONTRIBUTING.md)).

## 1.0.0

### Major Changes

- 88be259: First stable release of Skry (formerly AgentLens): quality scoring and observability for AI coding-agent sessions.
  
  - Snapshots a repository before and after an agent session, runs the project's own tests, type checker and linter (vitest, jest, `node --test`, pytest, tsc, eslint, mypy, ruff); output no parser recognises is reported as unrecognised and never scored as zero tests, and computes a deterministic 0-100 score with an itemised breakdown and attributed regressions.
  - Local-first: sessions live in SQLite under `.skry/`; the dashboard binds to localhost. Existing `.agentlens/` data is migrated automatically.
  - Concurrent, sandboxed check execution (no shell, scrubbed environment, process-tree kill) and a content-addressed result cache that lives outside the checkout and is disabled in CI.
  - Records sessions on its own: `skry hooks install` adds Claude Code or Cursor hooks (`--agent claude-code`, the default, or `--agent cursor`) that snapshot the working tree (including uncommitted and untracked files) at the session's start and end, with per-session or per-turn granularity; Codex, Gemini CLI and Aider sessions are recorded by wrapping the command with `skry run --agent`. Scoring runs in a detached background worker, so the hook itself only snapshots and records: in a 1,000-file repository its p95 on a Linux GitHub runner is 64-143 ms against a 250 ms budget, while on a Windows laptop the session-start and session-end hooks miss the budget (p95 about 440-470 ms, process start-up and git dominate; see `bench/README.md`).
  - Real tokens, models, tool calls and cost: read from Claude Code transcripts and priced at published rates, taken from Claude Code's own OpenTelemetry cost (`skry otel serve`, a local OTLP/HTTP receiver), or read from Codex rollouts, Gemini CLI chats and Aider's history (`skry run --agent`, `skry ingest`). Every cost records where it came from; an unknown cost stays unknown.
  - Skry Cloud (optional, self-hosted): `skry push` sends redacted session summaries, never code or prompts, to a Vercel + Supabase API with hashed keys, row-level security, rate limits and idempotent batches, and a shared org dashboard. A reference instance with a public demo org runs at https://skry-cloud.vercel.app/app. Its load test from a GitHub runner found and fixed a defect (a key's requests ran one at a time behind the rate-limit row lock); the 800 ms ingest budget is still missed on the Supabase free tier, whose burstable CPU runs out under sustained ingest (Cloud docs, *Load test*).
  - `skry ci` gates pull requests using the scoring configuration of the base commit, with an optional sticky PR comment. A build break, or regressed tests that make up at least half of the baseline's passing tests, is a critical regression and fails the gate whatever the score. A test command that exits non-zero without running a single test (every file failed to load) is a build break, never a clean 0 of 0.
  - `skry run -- <agent command>` starts the agent with its arguments exactly as given, never through a shell, so quoted prompts and characters such as `&` reach the agent unchanged. Commands that take a session id accept a unique prefix of 4 or more characters, as `skry sessions` prints them.
  - `skry bisect` finds the commit that introduced a regression in O(log n) probes; `skry compare` compares agents statistically.
  - Typed library API: `import { computeScore, detectRegressions, selectParsers, bisectFirstBad } from "skry"`, covered by SemVer and an API report checked in CI.
  - Releases are built by the `Release` GitHub Actions workflow: it attaches a CycloneDX SBOM to the GitHub Release and, once npm trusted publishing is set up for the package, publishes to npm with provenance.
  - Fixed before the first release: a top-level `tests/` directory was not recognised as test files when attributing regressions; a crashed `tsc` was scored as a clean type check; vitest runs with failures (`1 failed | 4 passed (5)`) were recorded as a single failure, and skipped and todo tests are now handled.

## 0.0.1 (never published)

The history before the first npm release, written from the merged pull requests (#1 to #10) and the earlier commit log, for people reading the repository. The first published version is 1.0.0, which carries the summary of all of this.

### Pull requests

- **#10 docs(capture):** design for session capture from Claude Code and Cursor hooks, agent transcripts and OpenTelemetry, with the agent readers. Design only; no behaviour change.
- **#9 site:** new public site and docs (Astro) and a restyled in-browser demo at `/app/`. Demo sessions are produced by the CLI's own generator and scored by the real engine. Playwright checks at 375, 768 and 1440 px and Lighthouse budgets run in CI.
- **#8 bench:** committed benchmarks for the performance budgets in the design (scoring a 1 MiB patch, the dashboard API on 10,000 sessions, bisection of 1,000 commits). The dashboard API missed its budget, so the session list is now sorted, filtered and paginated in SQL (100 rows per page, "Load more" in the dashboard); first page p95 went from 207 ms to 6.9 ms.
- **#7 checks:** check results are cached by content (git tree, command, toolchain fingerprint) outside the checkout, never in CI, and only when the tree after the run is the tree that was checked. `skry ci` now reads scoring weights, `min_score`, timeouts and the environment allow-list from the PR's base commit, closing a hole where a pull request could forge cached results or lower its own bar.
- **#6 checks:** test, type and lint checks run concurrently, without a shell, with timeouts, cancellation, output caps and whole-process-tree termination (including on Windows). Executables resolve only from PATH entries outside the repository; credential-looking environment variables and values are withheld from checks. The local dashboard no longer sends wildcard CORS headers and rejects unexpected `Host` headers.
- **#5 rename (breaking):** AgentLens is now Skry (`skry` on npm). Existing `.agentlens/` data and `agentlens.db` are migrated automatically to `.skry/`; `AGENTLENS_*` environment variables still work with a deprecation notice. The generated CI workflow now installs a pinned, integrity-checked Skry instead of running `npx skry@<version>` with `GITHUB_TOKEN` in scope. Added the MIT `LICENSE` file.
- **#4 build:** ESM bundle built with tsup, Node 22.13 or newer required (Node 18 and 20 are end of life), `node:sqlite` replaces `better-sqlite3` (no native build step), dependency refresh (commander 15, chokidar 5, Anthropic SDK 1.20, TypeScript 6), and a CI matrix of Ubuntu, macOS and Windows on Node 22, 24 and 26.
- **#3 docs:** system design (`docs/DESIGN.md`) and architecture decision records.
- **#2 fix:** pytest summaries were read as passed-first, so a failing run (`3 failed, 19 passed`) was scored as 19 passed and no failures; counts are now read by outcome name. `compare --agent A --vs B` printed agents in a different order than it subtracted them, which could contradict the sign of the difference.
- **#1 ci:** typecheck, tests and dashboard build on every push and pull request.

### Features built before the pull-request workflow

- Session capture: git snapshot before and after a session, diff, SQLite storage.
- Check orchestration for JavaScript and TypeScript (vitest, tsc, eslint) and Python (pytest, mypy, ruff), with parsed pass/fail counts and coverage.
- Deterministic 0-100 scoring with an itemised breakdown, and regression attribution to files and hunks.
- Read API with `--json` output, local dashboard with a client-side demo mode, and `skry watch` automation with diff-based cost estimates.
- CI mode (`skry ci`) with a score gate and sticky pull-request comment, agent adapters, an opt-in calibrated LLM judge, `skry bisect` (O(log n) probes) and statistical agent comparison (`skry compare`).
