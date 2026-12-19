---
title: Skry Cloud
description: Optional team mode. Push session summaries (never code) to a self-hosted API on Vercel and Supabase and read them per org.
order: 4.5
---

Skry works entirely on your machine. Skry Cloud is the optional team mode: each developer runs `skry push`, which
sends **summaries** of their sessions to an API your team hosts. Members then see one dashboard per org. You run it
yourself on Vercel and Supabase; there is no shared hosted service.

A reference instance runs at [skry-cloud.vercel.app/app](https://skry-cloud.vercel.app/app) (Vercel Functions in
Mumbai, Supabase free tier in the same region). Its public demo org holds the dashboard demo's 36 synthetic sessions,
sent through the real ingest API; anyone can read it without signing in.

## What is sent, and what never is

`skry push` sends one summary per ended session. The server rejects any field it does not know, so a client bug
cannot widen what is stored.

| Sent | Never sent |
|---|---|
| Session id, start and end times | Source code, patches, hunks |
| Score, score status and the score breakdown | File names and paths, the repository path |
| Check counts per phase: passed, failed, total, coverage, runtime | Raw check output |
| Diff statistics: files changed, lines added and removed | Commit SHAs and branch names |
| Tokens, cost and its source, tool-call counts (no arguments) | Prompts, transcripts, tool arguments |
| Regression descriptions (counts such as "3 tests regressed") and severities | Git remote URL (only a hash of it) |
| Agent and model names (can be hashed or dropped) | Task text, unless you opt in |

Before anything leaves your machine, check it:

```sh
skry push --dry-run
```

This prints the exact request bodies to stdout, one per batch, and a summary of the batching and redaction to
stderr. Nothing is sent. Here is a real dry run for a one-session repository:

```json
{"schema_version":1,"sessions":[{"id":"20dc67d9-355d-4b16-8bf0-ff968d50c9c1","agent":"claude-code","model":null,
"started_at":"2026-12-18T12:18:40.807Z","ended_at":"2026-12-18T12:18:42.355Z","score":100,"score_status":null,
"score_breakdown":[],"checks":[],"diff":{"files_changed":2,"lines_added":2,"lines_removed":0},"usage":{"tokens":216,
"input_tokens":null,"output_tokens":null,"cache_read_tokens":null,"cache_write_tokens":null,"cost_usd":0.000648,
"cost_source":"estimated","active_ms":null},"tool_calls":[],"regressions":[],"task":null,
"repo":"sha256:f60ecdb16e5e8e829d8346f19a25e2304ed38ace98f1c958ce4fd3792c2e8126"}]}
```

The task of that session contained a GitHub token; with the default policy the task is not sent at all.

## Connect the CLI

An operator of your deployment gives you an API key for your org (see [Self-hosting](#self-hosting)). Set the
endpoint and key in the environment:

```sh
export SKRY_CLOUD_URL=https://skry-cloud.example.com
export SKRY_CLOUD_KEY=skry_<prefix>_<secret>
skry push
```

Or put them in your **user** config file, `cloud.json` in `%APPDATA%\skry\` on Windows and in
`$XDG_CONFIG_HOME/skry/` (default `~/.config/skry/`) elsewhere:

```json
{
  "url": "https://skry-cloud.example.com",
  "key": "skry_<prefix>_<secret>",
  "redact": { "task": "redact" },
  "hashSalt": "a-secret-your-team-shares"
}
```

Environment variables win over the file. On macOS and Linux `skry push` warns when that file is readable by other
users. The endpoint and key are **never** read from the repository's `.skry/config.json`: a repository that set
them could send your sessions elsewhere, so `skry push` ignores them there and says so.

The endpoint must use HTTPS; plain HTTP is accepted only for `localhost`. Credentials in the URL are refused.

### Redaction

| Field | Default | Options |
|---|---|---|
| `task` | `drop` | `redact`: send it with secrets and paths replaced; `hash`: send a keyed hash |
| `agent` | `keep` | `hash`, `drop` |
| `model` | `keep` | `hash`, `drop` |
| `repo` | `hash` | `drop` |
| `regressions` | `keep` | `drop` (severities are still sent) |

`redact` replaces private keys, JWTs, URLs with credentials, vendor tokens (GitHub, GitLab, OpenAI, Anthropic,
Stripe, Slack, AWS, npm, Google, Supabase and Skry keys), bearer tokens, `password=`-style assignments, email
addresses and long hex or base64 runs with `[redacted:<kind>]`, and file paths with `[path]`. Hashes are
`h:` plus 32 hex characters; with `hashSalt` (or `SKRY_CLOUD_HASH_SALT`) they are an HMAC, so nobody can recover a
name by hashing a list of likely ones. Teammates who share the salt get the same hash for the same agent, so
grouping still works.

A repository can only make redaction **stricter**, never looser:

```json
{ "cloud": { "redact": { "task": "drop", "agent": "hash" } } }
```

in `.skry/config.json` applies to everyone who pushes from it. The stricter setting wins field by field.

Branch names are not recorded by Skry, so there is nothing to redact: they are never sent.

### How pushing works

- Only ended sessions are sent, oldest first. Sessions still being captured wait for the next push.
- Sessions go in batches of at most 50, each under 1 MiB, with an `Idempotency-Key` derived from the batch's session
  ids and contents. Retrying a batch, or sending the same session twice, never duplicates it.
- Timeouts, network errors and 408, 409, 429 and 5xx responses are retried, up to five attempts per batch, with
  exponential backoff and full jitter, never sooner than the server's `Retry-After`.
- A local cursor (the `sync_state` table in `.skry/skry.db`, per endpoint) records what each endpoint has
  acknowledged. A session is sent again only when its summary changes, for example after a re-score. `--all`
  ignores the cursor.
- A session the server rejects is reported with the reason and is not recorded, so it is retried next time. The
  command exits with status 1 if anything failed or was rejected.

See the [CLI reference](/docs/cli/#skry-push) for the flags.

## The org dashboard

The deployment serves the same dashboard as `skry dashboard` at `/app`, reading from the API instead of a local
database. Members sign in with an email link (Supabase Auth); the org picker in the header lists every org they
belong to. What Cloud never receives is shown as such: the diff panel says the source stayed on the developer's
machine, and the file tracks are empty.

A deployment can mark one org as a **public demo**: anyone can read it without signing in, and the dashboard labels
it as such. The demo org of the reference deployment holds the same 36 synthetic sessions as
`skry dashboard --demo`, each task prefixed "Synthetic:", sent through the real ingest API by
`cloud/scripts/seed-demo.ts`.

## API

All responses are JSON with `Cache-Control: no-store` and an `X-Request-Id` header. Errors have the shape
`{"error": "<code>", "message": "..."}`.

| Endpoint | Auth | Returns |
|---|---|---|
| `POST /api/v1/ingest` | `Bearer skry_<prefix>_<secret>` (an org API key) | `{accepted, unchanged, rejected[]}` |
| `GET /api/v1/health` | none | `{ok, db}`; 503 when the database is unreachable |
| `GET /api/v1/orgs` | Supabase access token, or none | Orgs the caller can read: their own and public demos |
| `GET /api/v1/sessions?org=&limit=&offset=&sort=&dir=&q=` | access token, or none for a public org | A page of sessions; `limit` 1 to 500, default 100 |
| `GET /api/v1/session?org=&id=` | as above | One session |
| `GET /api/v1/stats?org=` | as above | Org-wide averages and the score and coverage series |

`POST /api/v1/ingest` takes `{"schema_version": 1, "sessions": [...]}` with 1 to 50 sessions and a body of at
most 1 MiB. Each session is validated on its own: invalid ones come back in `rejected[]` with the reason while the
rest are stored. Status codes:

| Status | Meaning |
|---|---|
| 200 | Stored. `Idempotent-Replayed: true` when this is the stored response of an earlier identical request |
| 400 | Not JSON, not a valid envelope, or an invalid `Idempotency-Key` (8 to 200 of `A-Z a-z 0-9 . _ : -`) |
| 401 | Missing, unknown or revoked API key |
| 409 | A request with the same `Idempotency-Key` is still running; retry |
| 413 | Body over 1 MiB |
| 415 | `Content-Type` is not `application/json` |
| 422 | The `Idempotency-Key` was already used for a different body |
| 429 | The key's rate limit is used up; `Retry-After` says when to retry |
| 503 | The database is unavailable; `Retry-After: 5` |

Read endpoints answer 404 both for an org that does not exist and for one the caller may not read, so org names
cannot be probed. API keys can only ingest: a read with a `skry_` key is refused.

## Security

- **API keys** look like `skry_<12 hex prefix>_<64 hex secret>`. The database stores the prefix and the SHA-256 of
  the secret, nothing else; the key is printed once when created. Lookup is by prefix and the comparison is
  constant-time, with a dummy comparison for unknown prefixes so timing does not reveal which prefixes exist.
- **Org isolation** is enforced by Postgres row-level security on every table, not by application code. Reads run
  under the signed-in user's own token, so a bug in the API cannot return another org's rows. The tests run as each
  database role and check that a member of one org can neither read nor write another's data.
- **Rate limits** are a token bucket per API key, kept in Postgres so every serverless instance shares it (default
  60 requests burst, refilling 1 per second; set per key).
- **Retention**: a daily `pg_cron` job deletes sessions older than the org's `retention_days` (default 90), and
  idempotency receipts after 7 days.
- **Error reporting**: when `SENTRY_DSN` (API) or `VITE_SENTRY_DSN` (dashboard) is set, errors go to Sentry with
  user data, request bodies, headers, cookies and query strings stripped. Unset, the SDK is never loaded.

See [SECURITY.md](https://github.com/anonymousz77/AgentLens/blob/main/SECURITY.md#skry-cloud) for the threat
model.

## Self-hosting

You need a Supabase project and a Vercel project; both free tiers are enough for a small team. The full runbook,
with every command, is
[`cloud/DEPLOY.md`](https://github.com/anonymousz77/AgentLens/blob/main/cloud/DEPLOY.md). In short:

1. Create a Supabase project and apply the three SQL files in `cloud/supabase/migrations/` in order. The last one
   schedules the retention job if `pg_cron` is enabled.
2. Create a Vercel project with root directory `cloud/` and set `SUPABASE_URL`, `SUPABASE_SECRET_KEY`,
   `SUPABASE_PUBLISHABLE_KEY`, `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY` (plus the optional Sentry
   variables). Deploy.
3. Add the deployment's `/app` URL to Supabase Auth's redirect URLs.
4. Create an org and a key:

   ```sh
   cd cloud
   npm run admin -- create-org acme --name "Acme"
   npm run admin -- create-key acme --name alice-laptop
   npm run admin -- add-member acme alice@acme.example --role admin
   ```

   Members must have signed in once before they can be added. `revoke-key <prefix>` revokes a key.

To try everything locally without any account, run `npm run dev` in `cloud/`. It serves the real API handlers and
SQL on an in-process Postgres (PGlite) at `http://localhost:8787`, prints a key for a demo org and one for a load
org, and serves the dashboard if it has been built (`npm run build`).

## Load test

[`cloud/load/ingest.k6.js`](https://github.com/anonymousz77/AgentLens/blob/main/cloud/load/ingest.k6.js) holds
the ingest budget from the design: 50-session batches at a sustained 10 requests per second, p95 at most 800 ms,
under 1% failed requests and no dropped iterations. Every request carries new sessions and its own idempotency
key, so each one does the full write path.

```sh
BASE_URL=https://skry-cloud.example.com SKRY_CLOUD_KEY=skry_... k6 run cloud/load/ingest.k6.js
```

It writes a JSON summary to `cloud/load/results/`. The *Cloud load test* workflow runs it from a GitHub-hosted
runner, so the result does not depend on your own connection. `local-dev-server.json` only shows that the script works
(local dev server, p95 18.6 ms).

### Result on the reference instance: budget not met on the free tier

Measured on 19 December 2026 against [skry-cloud.vercel.app](https://skry-cloud.vercel.app) (Vercel Functions in
`bom1`, Supabase free tier in `ap-south-1`) from a GitHub runner in the United States, 2 minutes each, one key:

| Run | Requests/s × sessions | Median | p95 | Failed | Summary |
|---|---|---|---|---|---|
| Before the admission fix | 10 × 50 | 15.6 s | 15.8 s | 64.2% | `deployed-2026-12-19-before-admit-fix.json` |
| After the fix | 10 × 50 | 1.04 s | **13.3 s** | 3.7% | `deployed-2026-12-19.json` |
| After the fix, half the rate | 5 × 50 | 1.06 s | 15.0 s | 4.1% | `deployed-2026-12-19-rate5.json` |

The 800 ms budget is **not met** on this instance. Two causes, found from the database's own logs:

- **A defect, fixed.** The first version took the key's rate-limit token and wrote the batch in one transaction, so
  the bucket's row lock was held for the whole write and every request with one key ran one at a time. Admission now
  commits on its own (`ingest_admit`) before the write (`ingest_write`); a test on a real PostgreSQL holds a write open
  and checks the next request with the same key goes through. Failures fell from 64% to under 4%.
- **The free tier's CPU allowance.** Its database runs on a small shared machine with burst credits. While they
  last, each database call takes about 10 to 20 ms at the median (30 to 50 ms at p95) at the full rate. Minutes into
  sustained ingest at 250 to 500 sessions a second the credits run out and calls stall for seconds: afterwards a count
  over 100,000 cached rows took 8.4 s. Halving the rate did not help, which points at the machine, not the code.

About 0.4 s of every request here is the round trip from the runner in the United States to Mumbai. For a
team's real traffic, a few pushes an hour per developer, the free tier is far from this limit; a team that needs the
full budget sustained needs a non-burstable Supabase compute size, which was not tested.
