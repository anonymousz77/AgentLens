# ADR-0006: Content-addressed check cache and incremental lint

- Status: Accepted (cache location and incremental lint amended by [ADR-0014](0014-caches-outside-the-checkout.md))
- Date: 2026-12-11

## Context
The same tree is often checked more than once: `watch` re-baselines after every
session (the new baseline equals the previous final state), CI re-runs on the
same commit, bisection revisits commits, and `session end` immediately after
`session start` with no changes. Each costs a full test run.

## Decision
- Cache check results keyed by `sha256(tree_sha ‖ kind ‖ argv ‖ toolchain
  fingerprint)`. `tree_sha` comes from the snapshot commit Skry already writes,
  so the key changes exactly when content changes. The toolchain fingerprint
  hashes lockfiles (`package-lock.json`, `pnpm-lock.yaml`, `uv.lock`,
  `poetry.lock`, …), tool config files, and the runtime version.
- Incremental lint for file-local linters (ESLint, Ruff): per-file results are
  cached by blob SHA; a run lints only changed files and merges counts.
- Tests and type checks are whole-tree only (their results depend on the whole
  program), cached at tree level.
- Cached rows are marked `cached = 1` and shown as such; `--no-cache` bypasses.

## Alternatives considered
- **Time-based caching.** Wrong whenever files change within the window.
- **Incremental tests via dependency graphs** (affected-tests). Requires per
  ecosystem import analysis and is unsound with dynamic imports; out of scope.
- **No cache.** Correct but makes `watch` and bisection pay full price.

## Consequences
- Cache rows are pruned LRU at 500 entries per repo.
- Flaky tests can be "cached" as failures; bisect uses `--retries` and the
  cache stores the majority outcome.
