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

## Amendment (2026-12-18, implementation)
- **Separate deployment.** Cloud is its own Vercel project with root directory
  `cloud/`: the API under `cloud/api/v1/` and the org dashboard at `/app`. It
  is not part of the site deployment of
  [ADR-0015](0015-site-event-display-one-deployment.md): that one is static
  and holds no secrets, while Cloud needs the Supabase secret key, and a
  self-hoster should deploy only `cloud/`. Dynamic `[id]` routes are avoided;
  each endpoint is one file taking query parameters.
- **Dashboard reads go through the API**, not straight to PostgREST. The API
  forwards the member's Supabase access token and calls `SECURITY INVOKER`
  SQL functions with the publishable key, so RLS remains the enforcement
  point as decided above, while the dashboard keeps one HTTP contract for
  local and cloud data and the browser never needs table-level grants.
- **Keys.** Supabase's new `sb_secret_…` / `sb_publishable_…` keys are used
  (the legacy `service_role` / `anon` JWTs are accepted as fallbacks).
