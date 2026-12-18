---
"skry": major
---

First stable release of Skry (formerly AgentLens): quality scoring and observability for AI coding-agent sessions.

- Snapshots a repository before and after an agent session, runs the project's own tests, type checker and linter (vitest, jest, pytest, tsc, eslint, mypy, ruff), and computes a deterministic 0-100 score with an itemised breakdown and attributed regressions.
- Local-first: sessions live in SQLite under `.skry/`; the dashboard binds to localhost. Existing `.agentlens/` data is migrated automatically.
- Concurrent, sandboxed check execution (no shell, scrubbed environment, process-tree kill) and a content-addressed result cache that lives outside the checkout and is disabled in CI.
- `skry ci` gates pull requests using the scoring configuration of the base commit, with an optional sticky PR comment.
- `skry bisect` finds the commit that introduced a regression in O(log n) probes; `skry compare` compares agents statistically.
- Typed library API: `import { computeScore, detectRegressions, selectParsers, bisectFirstBad } from "skry"`, covered by SemVer and an API report checked in CI.
- Releases are published from GitHub Actions with npm provenance and ship a CycloneDX SBOM.
- Fixed before the first release: a top-level `tests/` directory was not recognised as test files when attributing regressions; a crashed `tsc` was scored as a clean type check; vitest runs with failures (`1 failed | 4 passed (5)`) were recorded as a single failure, and skipped and todo tests are now handled.
