# ADR-0008: Cloud sync sends summaries only, with redaction

- Status: Accepted
- Date: 2026-12-11

## Context
Local Skry data contains full patches, raw test output (which often includes
file paths, environment details and occasionally secrets) and task text written
by developers. Uploading any of it would make Skry Cloud a source-code store
with very different security obligations.

## Decision
`skry push` sends a fixed `CloudSessionSummary`: scores and breakdown, check
counts and coverage, diff *statistics* (files/lines), effort (tokens, cost,
cost source, tool-call aggregates, model), agent name, timestamps, regression
descriptions and severities. Never sent: patches, raw output, file paths,
absolute repo paths. Repository identity is `sha256` of the normalised remote
URL. Task text is opt-in (`cloud.include.task`), passed through secret-pattern
redaction (API keys, tokens, JWTs, private keys, emails, URLs with
credentials). The server schema rejects unknown fields, so a client bug cannot
widen the payload. `skry push --dry-run` prints the exact JSON.

## Alternatives considered
- **Upload everything, encrypt at rest.** Encryption does not reduce who can
  read it once decrypted for the dashboard; scope creep.
- **Client-side end-to-end encryption.** Prevents server-side aggregates, which
  are the point of team mode.
- **Hash everything.** Loses the regression descriptions that make the
  dashboard useful; descriptions contain counts, not code.

## Consequences
- Cloud views show no diffs; the UI says "source never leaves your machine".
- Redaction is tested property-style against generated secrets.
