# ADR-0005: Check execution — async process pool with a sandbox policy

- Status: Accepted
- Date: 2026-12-11

## Context
Checks (tests, type-check, lint) ran sequentially with `spawnSync` and
`shell: true`, inheriting the full environment, with no cancellation. Problems:
total latency = sum of checks; Ctrl+C left orphaned processes; every secret in
the developer's shell (`GITHUB_TOKEN`, `AWS_*`, `ANTHROPIC_API_KEY`) was handed
to child processes; shell parsing of command strings invited injection when
commands come from config.

## Decision
- An async `TaskPool` runs checks concurrently (default `min(3, cpus - 1)`),
  each with: timeout (default 300 s), output cap (10 MiB, keeps the tail where
  summaries live), `AbortSignal` cancellation, and process-tree termination
  (`taskkill /T /F` on Windows, process-group `SIGTERM` → `SIGKILL` elsewhere).
- No shell. Commands are argv arrays; on Windows, `npm`/`npx`/`.cmd` shims are
  resolved to their executables explicitly.
- Environment allow-list: `PATH`, home/temp dirs, locale, `CI`, toolchain
  variables (`NODE_*`, `PYTHON*`, `VIRTUAL_ENV`, `GOPATH`, `CARGO_HOME`, …).
  Variables matching secret patterns are removed unless listed in
  `checks.env.allow`.
- Optional OS network isolation (`checks.sandbox.network: "deny"`): Linux
  `unshare --net --map-root-user` when available, macOS `sandbox-exec` with a
  deny-network profile; otherwise Skry warns that isolation is unavailable and
  runs without it (never silently claims isolation).

## Alternatives considered
- **Docker/containers per check.** Strong isolation, but requires Docker, breaks
  checks that depend on the host toolchain, and adds seconds of startup. Could
  be added later as a sandbox backend.
- **worker_threads running the checks.** Checks are external processes; threads
  add nothing. The pool is of child processes.
- **Keep `shell: true`.** Simplest on Windows, but every config-supplied command
  becomes shell-interpreted. Rejected.

## Consequences
- Wall time ≈ slowest check instead of the sum.
- Projects whose tests legitimately need a secret must allow-list it; the
  error message names the variable that was stripped.
- Running a repository's checks still executes that repository's code; Skry
  documents this and CI mode uses `pull_request` (no secrets) for forks.
