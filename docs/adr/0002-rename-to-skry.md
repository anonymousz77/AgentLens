# ADR-0002: Rename AgentLens to Skry, with backward compatibility

- Status: Accepted
- Date: 2026-12-11

## Context
The project was developed as "AgentLens". The npm name `agentlens` is owned by
an unrelated publisher (`agentlens@1.0.0`), so the README's `npx agentlens init`
executed a stranger's package — a correctness and supply-chain problem, not a
branding one. `skry` was verified free on npm on 2026-12-11. Existing users (who
built from source) have `.agentlens/` directories, `AGENTLENS_*` variables and
`.github/workflows/agentlens.yml` files.

## Decision
- Package and binary: `skry`. The GitHub repository keeps the name
  `AgentLens` (external links point at it); the README says "formerly AgentLens".
- Data directory `.skry/` with database `skry.db`. On first run, an existing
  `.agentlens/` is migrated automatically: WAL checkpoint → atomic directory
  rename (copy-verify-keep fallback across devices) → `agentlens.db` renamed →
  `meta.migrated_from` recorded. If both directories exist, `.skry/` wins and a
  warning names the stale one.
- Environment: `SKRY_*` is canonical; each `AGENTLENS_*` equivalent is read as a
  fallback with a single deprecation notice per process.
- CI: `skry ci init` writes `.github/workflows/skry.yml` and offers to replace a
  detected `agentlens.yml`; generated workflows pin `npx skry@<major>`.
- No `agentlens` binary alias is shipped.

## Alternatives considered
- **Keep the AgentLens name under a scope (`@agentlens/cli`).** Avoids the
  rename but keeps the unscoped-name trap: users typing `npx agentlens` still
  get the other package. Rejected.
- **Ship an `agentlens` bin alias in the `skry` package.** Smooths muscle
  memory, but collides (EEXIST) with the other `agentlens` package on global
  installs and keeps the confusing name alive. Rejected; the migration covers
  data, config and env, which is where compatibility matters.
- **Manual migration (`skry migrate`).** Explicit, but every existing user would
  first see an empty dashboard. Automatic, idempotent migration chosen; the
  command still exists for scripted use.

## Consequences
- Tests cover: fresh init, migration of a populated `.agentlens/`, both
  directories present, env fallback precedence, idempotent re-run.
- Docs, UI strings, CLI output and the dashboard title all say Skry.
