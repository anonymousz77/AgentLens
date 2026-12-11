# ADR-0007: Skry Cloud on Vercel Functions + Supabase Postgres with RLS

- Status: Accepted
- Date: 2026-12-11

## Context
Teams want one view of agent sessions across developers. The service must be
optional, self-hostable by a small team, cheap at low volume, and isolate
organisations strictly. Writes are bursty batches from CLIs; reads are
dashboard queries by authenticated members.

## Decision
- **API**: stateless Vercel Functions (Node runtime) under `cloud/api/`, written
  against Web `Request`/`Response` so the same handlers run on any Node host.
- **Database**: Supabase Postgres. Row Level Security on every table; members
  read their orgs' rows via `org_members`; only the server (service role)
  writes sessions; API keys are created through a `SECURITY DEFINER` RPC.
- **Auth**: CLI → API uses per-org API keys (`skry_<prefix>_<secret>`, only
  `sha256(secret)` stored). Dashboard → database uses Supabase Auth JWTs, so
  RLS is enforced by Postgres itself rather than by application code.
- **Dashboard**: the existing React dashboard built in `cloud` mode.
- **Retention**: `pg_cron` job inside the database.
- **Errors/traces**: Sentry for API and dashboard.

## Alternatives considered
- **Long-running Node server + any Postgres.** Most portable, but needs a host
  with uptime management; the handlers stay portable anyway.
- **Firebase/Firestore.** Security rules are comparable to RLS, but relational
  aggregates (per-agent averages, time series) are awkward and costly.
- **Application-level tenancy checks only.** One missed `WHERE org_id = …`
  leaks data across orgs; RLS makes the database the enforcement point.
- **Supabase Edge Functions for ingest.** Keeps everything in one vendor, but
  Deno runtime diverges from the CLI's Node code that shares schemas.

## Consequences
- Two managed services to self-host (Vercel-compatible host + Postgres).
- RLS policies are tested with SQL tests that assume each role.
