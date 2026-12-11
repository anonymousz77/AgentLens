# ADR-0001: Record architecture decisions

- Status: Accepted
- Date: 2026-12-11

## Context
Skry spans a CLI, a local database, several capture integrations, a web
dashboard and an optional hosted service. Decisions such as "why SQLite" or
"why no Docker sandbox" are revisited by every new contributor; without a
record, the reasoning is lost and decisions get relitigated or silently
reversed.

## Decision
Architecturally significant decisions are recorded as numbered Markdown ADRs in
`docs/adr/`, one decision per file, using: Context → Decision → Alternatives
considered (each with trade-offs) → Consequences. ADRs are immutable once
accepted; a change of mind is a new ADR that supersedes the old one and both
link to each other. `docs/DESIGN.md` describes the current system and links to
ADRs instead of duplicating them.

## Alternatives considered
- **Design doc only.** Lower overhead, but the doc describes *what is*, not *why
  it was chosen over X*, and history is lost on every edit.
- **Wiki / issue threads.** Discoverable only to people who already know where
  to look; not versioned with the code they explain.

## Consequences
- A PR that changes a recorded decision must add a superseding ADR.
- Reviewers can reject PRs that contradict an accepted ADR without discussion.
