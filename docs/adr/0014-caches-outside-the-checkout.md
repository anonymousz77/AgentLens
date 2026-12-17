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
- The key is `sha256(format ‖ tree ‖ run directory ‖ context ‖ kind ‖ argv ‖ toolchain ‖ env)`.
  The run directory (relative to the repository top) keeps the packages of a
  monorepo apart. The context (the developer's checkout or a temporary
  worktree of the commit) keeps apart runs that see different untracked,
  ignored files such as generated sources. The toolchain part covers the
  resolved executables, package-manager install markers, installed Python
  distributions, untracked `.env*` files, and the files of any source tree
  the checks import from outside the repository (packages linked into
  `node_modules`, editable Python installs of sibling projects), read in the
  run directory and every directory above it up to the repository top, where
  a monorepo hoists its dependencies. When such a source tree is too large to
  scan (over 20,000 files), the run is not cached at all.
- Results are stored only when, after the run, the tree and the toolchain
  fingerprint are both unchanged (a check that installs or relinks
  dependencies stores nothing) and no file of the tree was modified while the
  checks ran, even if it was changed back. Runs that timed out, could not
  start or were killed from outside (a signal, the OOM killer) are never stored. Installed packages are recognised by the lock
  markers of npm, pnpm and Yarn and by each top-level package's
  `package.json`, which covers package managers without a marker (Bun). `skry watch` also
  vetoes storing when any file changed during the run, even if it was changed
  back. A failing cache (locked, full, corrupt) is skipped with a warning;
  the checks still run and are reported.
- The cache is never read or written in CI (`CI`, `GITHUB_ACTIONS`, and the
  markers of CI systems that do not set `CI`, such as `TF_BUILD`,
  `JENKINS_URL` and `TEAMCITY_VERSION`), under
  `skry ci`, or with `--no-cache` / `SKRY_NO_CACHE=1`.
- Tool caches Skry controls are redirected: locally into Skry's
  per-repository cache directory; in CI (or with `--no-cache`) to a fresh
  scratch directory or switched off (`tsc --incremental --tsBuildInfoFile`,
  `ruff --no-cache`, `mypy --no-incremental`, `jest --no-cache`, pytest
  `cache_dir` always fresh so a repository `--lf` cannot shrink the suite,
  unless the repository switches pytest's cache plugin off).
  Repository-defined scripts (`npm test`) run exactly as written, so the
  redirect does not reach a tool those scripts start with its own cache
  settings (see Consequences).
- `skry ci` reads every `.skry/config.json` setting (scoring weights, the
  gate's `min_score`, check timeouts) from a commit, never the working tree:
  the base commit when there is one (a GitHub merge queue run takes it from
  the event payload, as it sets no `GITHUB_BASE_REF`). Without a base it uses the config
  committed at HEAD only on the developer's own machine and, in CI, for
  builds of a protected branch (`GITHUB_REF_PROTECTED`,
  `CI_COMMIT_REF_PROTECTED`; a scheduled GitHub build runs the default
  branch); otherwise the defaults. If a base was given but cannot be resolved
  (a shallow clone), the defaults apply and `skry ci` says so. Uncommitted
  settings apply only with `--working-tree-config`, which is refused in CI;
  without it, `skry ci` points out a working-tree config that differs from
  the one in force. `skry init` writes a `.skry/.gitignore` that keeps the
  database out of git but lets `config.json` be committed.
- Incremental lint is delegated to the tools: Ruff's own cache (relocated as
  above). ESLint is cached at tree level only.

## Consequences
- A poisoned database, result cache or tool cache committed by a branch has
  no effect; `src/ci/poisoning.test.ts` keeps it that way.
- Results for a gitignored input that is not part of the fingerprint (for
  example generated sources or a `dist/` the tests import) can be stale until
  the tree changes; `--no-cache` re-runs everything. Fingerprinting ignored
  files was rejected: checks themselves write ignored output (coverage
  reports, test results, logs), so every run would change the key and nothing
  would ever be reused.
- The PR controls its own check commands (`package.json` scripts, test
  config), and with them any cache those commands read. A PR that commits a
  jest `cacheDirectory` together with `"test": "jest"` can replay cached
  results, but so can a PR that changes `"test"` to print a passing summary.
  Skry's CI score is therefore a measurement of honest changes, not a defense
  against a PR that rewrites how it is tested; review changes to test
  scripts and test config as you would any other code. The same goes for
  the workflow file, which a `pull_request` build runs from the PR, and the
  `--min-score` / `--no-fail` flags it passes. What Skry guarantees is that
  nothing *it* stores, and no setting it reads from `.skry/config.json`, can
  be supplied by the PR.
- A flaky failure stays cached for its tree. Bisect retries bypass the cache
  for every attempt after the first.
