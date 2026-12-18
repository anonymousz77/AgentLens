# ADR-0004: Layered session capture — git for quality, agent records for effort

- Status: Accepted
- Date: 2026-12-11 (amended 2026-12-17 by the [capture design](../designs/capture.md))

## Context
The original design inferred everything from git diffs: session boundaries from
file activity and cost from changed-line counts. That cannot report real tokens,
cost, tool calls or the agent's own session identity. Each agent exposes
different, partly undocumented surfaces: Claude Code (hooks with stdin JSON,
JSONL transcripts, OpenTelemetry metrics/events), Codex CLI (rollout JSONL),
Gemini CLI (append-only session JSONL), Cursor (hooks, no local token data),
Aider (markdown chat history with per-message usage lines).

## Decision
Two independent layers joined by session:
1. **Quality layer (always git).** Baseline/final snapshots, diff and checks are
   computed from the working tree, independent of which agent ran. This is the
   source of truth for the score.
2. **Effort layer (agent records).** Per-source readers normalise into one
   `AgentUsage` record (tokens by kind, cost with provenance, tool-call
   aggregates, timestamps). Cost order: reported (complete OTLP, or Aider's
   own) > transcript-priced > manual tokens > `null` for sessions an agent
   reader identified; a diff estimate only for sessions no reader identified.
   `cost_source` is stored and displayed. Unknown is `null`, never a guess.

Sources are read-only consumers of the agent's records; Skry never modifies
transcripts or agent config except when the user runs `skry hooks install`,
which edits only Skry's own entries under `hooks` and, with `--otel`, the
telemetry variables in the `env` block of the user settings (Claude Code
2.1.282 and later ignore telemetry variables in project and local settings).
The keys and values Skry wrote are recorded outside the repository, and
`uninstall --otel` removes exactly those that still hold them; no backup file
is written.

## Alternatives considered
- **OpenTelemetry only.** Standard and push-based, but Claude Code-specific
  today, off by default, and sampled on an export interval (late data on exit).
- **Transcripts only.** Complete and post-hoc, but formats are undocumented
  and give no real-time boundaries.
- **Proxying the model API** (intercept HTTPS to the provider). Exact usage for
  every agent, but invasive (certificates, base-URL overrides), breaks
  subscription-based agents and is a security liability. Rejected.

## Consequences
- Each reader ships with generated fixtures (a seeded generator that also
  writes the expected totals) and contract tests; a format change fails CI
  rather than producing wrong numbers. Real transcripts are never committed.
- Transcript readers de-duplicate per-response usage (Claude Code repeats
  `usage` on every content-block line of one `message.id`; Codex
  `total_token_usage` is cumulative).
