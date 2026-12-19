# Skry

> Local-first quality scoring and observability for AI coding-agent sessions. **Formerly AgentLens** — it will be published to npm as `skry` and is not on npm yet (build it from source, below); the unscoped `agentlens` package on npm is an unrelated project.

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](#license)
[![Node](https://img.shields.io/badge/node-%3E%3D22.13-brightgreen.svg)](https://nodejs.org)
[![CI](https://github.com/anonymousz77/AgentLens/actions/workflows/ci.yml/badge.svg)](https://github.com/anonymousz77/AgentLens/actions/workflows/ci.yml)

## What is Skry

Skry instruments AI coding-agent sessions (Claude Code, Cursor, Aider, …): it snapshots your repo before and after an agent works, runs your project's own tests, type-checker, and linter, and computes a **0–100 session quality score** answering whether the session made the codebase better or quietly worse. Everything stays on your machine in local SQLite — no data leaves by default.

## Quickstart

The `skry` package is not on npm yet, so build it from source (Node.js 22.13 or newer):

```bash
git clone https://github.com/anonymousz77/AgentLens.git skry && cd skry
npm ci && npm run build && npm link   # CLI bundle + dashboard; puts `skry` on PATH

cd /path/to/your/repo
skry init              # initialize .skry/ in the current repo
skry watch             # auto-record sessions while an agent works
skry dashboard         # open the local dashboard (http://localhost:4319)
skry dashboard --demo  # explore with synthetic data — no setup required
```

To record Claude Code or Cursor sessions automatically, install Skry's hooks in the repository:

```bash
skry hooks install                      # Claude Code: snapshot at session start and end, score in the background
skry hooks install --granularity turn   # or one Skry session per prompt
skry hooks status                       # where hooks are installed; `skry hooks uninstall` removes exactly them
skry hooks install --otel && skry otel serve   # optional: record Claude Code's own reported cost
skry run --agent codex -- codex exec "fix the failing test"   # Codex, Gemini CLI and Aider: wrap the command
```

**Site and docs:** [agent-lens-one.vercel.app](https://agent-lens-one.vercel.app) · **Live demo:** [agent-lens-one.vercel.app/app](https://agent-lens-one.vercel.app/app/) (36 synthetic sessions, scored by the real engine)

## Features

- **Session Capture** — git-based before/after snapshots and diffs of each agent session, recorded automatically through Claude Code and Cursor hooks (`skry hooks install`), by wrapping a command (`skry run`) or by watching the files (`skry watch`).
- **Real Usage and Cost** — tokens, model and tool calls from Claude Code's transcripts, priced at Anthropic's published rates or taken from Claude Code's own OpenTelemetry cost (`skry otel serve`); Codex rollouts, Gemini CLI chats and Aider's history (with Aider's own cost) through `skry run --agent`, or attached later with `skry ingest`; every cost is labelled with where it came from, and an unknown cost stays unknown instead of being guessed.
- **Test · Type · Lint** — auto-detects and runs your project's own test, type-check, and lint commands (pytest, vitest, tsc, eslint, mypy, ruff) and parses the results.
- **Deterministic Scoring** — a transparent, config-weighted 0–100 score; same inputs always yield the same number.
- **Regression Attribution** — `O(log n)` git bisection pinpoints the exact commit that introduced a check regression.
- **Calibrated LLM-as-Judge** — an opt-in qualitative judge, measured against hand-labeled fixtures for reliability.
- **CI Mode** — score a PR/commit and gate the build, with optional sticky PR comments.
- **Check Cache** — results are reused when the exact tree was already checked (keyed by content, toolchain and environment), so chained sessions and bisect revisits are free. The cache lives in your user cache directory, never in the repository, and is off in CI. Gitignored inputs such as generated code are not part of the key: after regenerating them, `--no-cache` re-runs everything.

## How it works

1. **Snapshot** — capture the repo state (git tree) at the start of a session.
2. **Run Checks** — execute the detected test/type/lint commands and parse pass/fail counts.
3. **Score** — compute the 0–100 quality score from check deltas, regressions, and coverage.
4. **Compare** — diff against the baseline to surface what improved and what regressed.

## CI mode

```bash
skry ci --min-score 80              # exit 1 if score < 80 or a critical regression
skry ci --base main --comment       # delta vs base ref, post a sticky PR comment
skry ci --min-score 80 --no-fail    # report-only: always exit 0
```

The gate exits `0` when the score is at or above `--min-score` (default `70`) and there are no critical regressions, otherwise `1`. Pass `--no-fail` to always exit `0` (report-only). `skry ci init` scaffolds a starter `.github/workflows/skry.yml` that installs a published Skry version pinned by lockfile and integrity hash, so it needs the npm release: until then it stops without writing anything, while `skry ci` itself works from a source build ([CI docs](https://agent-lens-one.vercel.app/docs/ci/#set-it-up)). Scoring weights and the gate's `min_score` come from the committed `.skry/config.json` of the base commit, so a pull request cannot lower the bar by editing that file (commit the file; `skry init` lets git track it). To try uncommitted settings locally, pass `--working-tree-config`. Flags such as `--min-score` and `--no-fail` live in the workflow file, which a `pull_request` build runs from the PR itself: protect the workflow with code review (see [SECURITY.md](SECURITY.md#ci-trust-model-skry-ci-on-a-pull-request)).

## Skry Cloud (optional team mode)

```bash
export SKRY_CLOUD_URL=https://skry-cloud.example.com SKRY_CLOUD_KEY=skry_...
skry push --dry-run   # print the exact JSON that would be sent, send nothing
skry push             # send new or changed session summaries
```

A reference instance with a public demo org runs at [skry-cloud.vercel.app/app](https://skry-cloud.vercel.app/app).

A self-hosted API (Vercel Functions + Supabase Postgres, in [`cloud/`](cloud/)) that collects session **summaries** from a team and shows them per org in the same dashboard. Code, diffs, check output, file paths and commit SHAs never leave the machine; task text is off by default and agent names can be hashed. Orgs are isolated by Postgres row-level security, API keys are stored as hashes, and ingestion is idempotent and rate-limited per key. See the [Skry Cloud docs](https://agent-lens-one.vercel.app/docs/cloud/) and the [deployment runbook](cloud/DEPLOY.md).

## Architecture

```
 Claude Code · Codex · Gemini CLI · Cursor        Aider or any command
        │ hooks (session start, tool use, end)            │ skry run / skry watch
        ▼                                                 ▼
 ┌──────────────────────────────┐            ┌──────────────────────────────┐
 │ skry hook  (fast path)       │            │ skry run --agent <name>      │
 │ snapshot via temp git index  │            │ snapshot before and after    │
 └──────────────┬───────────────┘            └──────────────┬───────────────┘
                │ session ready                             │
                ▼                                           ▼
 ┌──────────────────────────────────────────────────────────────────────────┐
 │ detached worker (skry internal drain, heartbeat lock, 3 attempts)        │
 │ tests · type check · lint on both trees, no shell, process-tree cleanup  │
 │ usage: transcripts · OTLP receiver · Codex · Gemini · Aider              │
 │ score 0-100 + regressions                                                │
 └───────────────────────────────────┬──────────────────────────────────────┘
                                     ▼
                     ┌───────────────────────────────┐
                     │ SQLite  .skry/skry.db         │
                     └───────┬───────────────┬───────┘
                             │               │ skry push (summaries only)
                             ▼               ▼
              ┌─────────────────────┐   ┌───────────────────────────────┐
              │ dashboard           │   │ Skry Cloud (optional)         │
              │ localhost:4319      │   │ Vercel Functions + Supabase   │
              └─────────────────────┘   └───────────────────────────────┘
```

Design: [`docs/DESIGN.md`](docs/DESIGN.md), [capture design](docs/designs/capture.md), decisions in [`docs/adr/`](docs/adr/).

## Demo mode

```bash
skry dashboard --demo
```

Launches the dashboard backed by ~36 deterministic, in-memory synthetic sessions (seeded, so screenshots are reproducible). It never reads or writes your real database — handy for trying Skry with zero setup.

## Quality

Every pull request runs on Ubuntu, macOS and Windows with Node 22, 24 and 26. What backs the numbers:

| Check | Result | Evidence |
|---|---|---|
| Mutation score (Stryker) on scoring, check parsers and bisection | **95.46 %** (523 killed, 3 timed out, 24 survived, 1 not covered) | [`reports/mutation/SUMMARY.md`](reports/mutation/SUMMARY.md), [`mutation.json`](reports/mutation/mutation.json), [`mutation.html`](reports/mutation/mutation.html) |
| Line coverage (V8), enforced in CI | 77.26 % lines, 76.78 % statements, 71.36 % branches, 81.03 % functions (CI, Ubuntu); the build fails below 76 / 76 / 70 / 80 | `vitest.config.ts`, `coverage` artifact of each CI run |
| Property tests (fast-check) | scoring bounds, determinism and monotonicity; parsers never throw and round-trip generated summaries; bisection finds the first bad commit in at most ceil(log2 n) probes | `src/**/*.property.test.ts` |
| Browser tests (Playwright) | the public demo and the local dashboard against a seeded 130-session database: filter, sort, Load more, keyboard, 375 px | `site/e2e/`, `e2e/` |
| Public API | `import { computeScore } from "skry"`; API Extractor report checked in, CI fails when it drifts | [`etc/skry.api.md`](etc/skry.api.md) |
| Supply chain | zero `npm audit` findings in the root, dashboard and site; the release workflow builds each release with a CycloneDX SBOM attached to its GitHub Release and publishes to npm with provenance through trusted publishing (no release has been cut yet) | [`SECURITY.md`](SECURITY.md#dependency-audit), [`release.yml`](.github/workflows/release.yml) |

Mutation testing is slow, so it runs weekly and on demand ([`mutation.yml`](.github/workflows/mutation.yml)), not on every pull request: `npm run mutation`.

## Roadmap

- [x] Regression attribution via bisection
- [x] Agent comparison statistics
- [x] Calibrated LLM judge
- [x] Site, docs and in-browser demo ([ADR-0015](docs/adr/0015-site-event-display-one-deployment.md))
- [x] Paginated session list in the dashboard API: p95 6.9 ms at 10,000 sessions ([measured](bench/README.md#how-the-api-budget-was-met))
- [x] Skry Cloud: self-hosted team mode with `skry push` ([docs](https://agent-lens-one.vercel.app/docs/cloud/))
- [x] Session capture from agent hooks, with tokens and cost from transcripts, OpenTelemetry, Codex, Gemini CLI and Aider ([docs](https://agent-lens-one.vercel.app/docs/capture/))
- [ ] npm publish (next)

## Upgrading from AgentLens

Run any `skry` command in a repository that has an `.agentlens/` directory and it is moved to `.skry/` automatically, keeping your session history. If an old AgentLens `watch` or `dashboard` process still has the database open, Skry keeps using `.agentlens/` in place and finishes the move on the next run after you stop it — data is never copied into two places. Replace any `.github/workflows/agentlens.yml` with the output of `skry ci init`.

## Contributing

Issues and PRs are welcome on the [project repository](https://github.com/anonymousz77/AgentLens). Setup, tests, commit style and the release process are in [CONTRIBUTING.md](CONTRIBUTING.md); changes are listed in [CHANGELOG.md](CHANGELOG.md).

## License

MIT
