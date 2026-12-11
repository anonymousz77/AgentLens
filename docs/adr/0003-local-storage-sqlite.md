# ADR-0003: Local storage in SQLite via better-sqlite3

- Status: Superseded by [ADR-0013](0013-node-sqlite-driver.md) (driver only; SQLite storage stands)
- Date: 2026-12-11

## Context
Skry stores sessions, diffs, check results, usage and caches per repository.
Requirements: zero setup, single-file portability, transactional writes from
short-lived processes (hooks), concurrent readers (dashboard) with occasional
writers (hooks, watch), and fast synchronous access from a CLI.

## Decision
Use SQLite in WAL mode through `better-sqlite3` (v13, Node ≥ 22), with
`busy_timeout = 5000` and per-repo lock files for the two long write paths
(baseline, finalize). All access goes through `src/db/*` functions so the
driver can be swapped without touching callers.

## Alternatives considered
- **Node built-in `node:sqlite`.** No native dependency (better `npx`
  reliability). However on Node 22 — an LTS line Skry must support until
  2027-04 — it is experimental and prints a warning on every run, and its
  class name changed (`DatabaseSync` → `Database`). Revisit when Node 22 leaves
  support; the `src/db` boundary keeps the swap contained.
- **JSON files.** Simple, but no transactions, no concurrent writers, and
  aggregate queries become full scans.
- **Embedded KV (LMDB/LevelDB).** Fast, but the dashboard needs relational
  queries (joins, aggregates); SQLite gives them for free.

## Consequences
- A native module: prebuilt binaries cover Linux/macOS/Windows on x64/arm64 for
  supported Node versions; the OS × Node CI matrix proves installation works.
- The DB file is per repository (`.skry/skry.db`) and git-ignored.
