# ADR-0013: Use Node's built-in `node:sqlite` instead of better-sqlite3

- Status: Accepted (supersedes [ADR-0003](0003-local-storage-sqlite.md) on the driver choice; SQLite itself stays)
- Date: 2026-12-11

## Context
ADR-0003 chose `better-sqlite3`. While widening CI to Ubuntu/macOS/Windows ×
Node 22/24/26, `npm ci` failed on Windows + Node 22: better-sqlite3 13 ships
N-API prebuilds inside the package, but npm 10 (bundled with Node 22) still runs
the implicit `node-gyp rebuild`, which needs a Visual Studio toolchain just to
configure. On a Windows machine without Build Tools, `npx skry` would fail to
install. better-sqlite3 12 avoids that with `prebuild-install`, but npm 11
(Node 24/26) gates dependency install scripts behind an `allowScripts`
allow-list (recent 11.x releases skip unlisted scripts; `npx` and global
installs have no project file to list them in), so a binary fetched by an
install script cannot be relied on either. No better-sqlite3 version installs
cleanly across the whole supported matrix.

`node:sqlite` is built into Node ≥ 22.13 without a flag, is marked Stable in
Node 26, and its core API (`DatabaseSync`, `prepare`, `exec`, `run/get/all`)
has not changed across the supported range. On Node 22/24 it prints one
`ExperimentalWarning` when first loaded.

## Decision
- Use `node:sqlite` through a single boundary module, `src/db/driver.ts`
  (`openSqlite`, `transaction`, `Db` type). No other module imports the driver.
- Raise `engines.node` to `>=22.13.0` (first release with unflagged
  `node:sqlite`).
- Load the module lazily via `createRequire` and filter only the SQLite
  `ExperimentalWarning` during that load; every other warning passes through.
- Re-implement the two better-sqlite3 conveniences Skry used: pragmas via
  `exec`, and `transaction()` with nesting tracked in a `WeakMap`
  (`DatabaseSync#isTransaction` only exists from 22.16).

## Alternatives considered
- **Keep better-sqlite3 13, require Build Tools on Windows + Node 22.** Honest,
  but the first-run experience on a common platform would be a compiler error.
- **better-sqlite3 12 (prebuild-install).** Depends on an install script that
  npm 11's `allowScripts` policy skips for unlisted packages.
- **sql.js / WASM SQLite.** No native code, but the database lives in memory and
  must be serialised to disk on every write — wrong for concurrent hook
  processes writing the same file.

## Consequences
- Zero native dependencies; `npx skry` installs with no download or compile step.
- The warning filter is a small, tested shim that becomes dead code once
  Node 26 is the minimum; remove it then.
- `node:sqlite` returns rows as plain objects typed `Record<string, …>`, so DB
  helpers cast rows to their domain types at the boundary.
