# ADR-0014: Caches live outside the checkout and are off in CI

- Status: Accepted (amends [ADR-0006](0006-content-addressed-check-cache.md))
- Date: 2026-12-16

## Context
ADR-0006 put check results in a `check_cache` table of the repository's
database (`.skry/skry.db`) and planned per-file incremental ESLint and Ruff.
A review of the trust boundaries found two problems:

1. **Anything inside the checkout can be committed.** A branch can add a
   forged `.skry/` database, or a tool's own cache (`.tsbuildinfo`,
   `.ruff_cache`, `.mypy_cache`, `.pytest_cache`, a jest `cacheDirectory`)
   whose entries match the branch's files and claim they are clean. Opening
   that branch locally, or scoring it in CI, would then report results the
   code does not produce.
2. **Per-file lint results are not file-local.** ESLint's import and
   type-aware rules (`import/no-cycle`, typescript-eslint's project service)
   read other files, so caching results by blob SHA returns stale answers when
   a *different* file changes. Ruff already ships a content-hash cache of its
   own that handles its invalidation correctly.

## Decision
- The check result cache is a separate SQLite file in the user's cache
  directory (`$SKRY_CACHE_DIR`, else `%LOCALAPPDATA%\skry\cache`,
  `~/Library/Caches/skry`, `$XDG_CACHE_HOME/skry`), one per repository keyed
  by the canonical path of git's common directory, so worktrees share it.
  Nothing under the checkout is ever read as a cache.
- The key is `sha256(format ‖ tree ‖ kind ‖ argv ‖ toolchain ‖ env)`. The
  toolchain part covers the resolved executables, package-manager install
  markers, installed Python distributions and untracked `.env*` files.
  Results are stored only when the tree is unchanged after the run, and runs
  that timed out or could not start are never stored.
- The cache is never read or written in CI (`CI`, `GITHUB_ACTIONS`), under
  `skry ci`, or with `--no-cache` / `SKRY_NO_CACHE=1`.
- Tool caches Skry controls are redirected: locally into Skry's
  per-repository cache directory; in CI (or with `--no-cache`) to a fresh
  scratch directory or switched off (`tsc --incremental --tsBuildInfoFile`,
  `ruff --no-cache`, `mypy --no-incremental`, `jest --no-cache`, pytest
  `cache_dir` always fresh so a repository `--lf` cannot shrink the suite).
  Repository-defined scripts (`npm test`) run exactly as written.
- In CI every `.skry/config.json` setting (scoring weights, the gate's
  `min_score`, check timeouts) comes from the base commit, never the PR.
- Incremental lint is delegated to the tools: Ruff's own cache (relocated as
  above). ESLint is cached at tree level only.

## Consequences
- A poisoned database, result cache or tool cache committed by a branch has
  no effect; `src/ci/poisoning.test.ts` keeps it that way.
- Results for a gitignored input that is not part of the fingerprint (for
  example a generated file outside `node_modules`) can be stale until the tree
  changes; `--no-cache` re-runs everything.
- A flaky failure stays cached for its tree. Bisect retries bypass the cache
  for every attempt after the first.
