# ADR-0009: Rate limiting and idempotency in Postgres

- Status: Accepted
- Date: 2026-12-11

## Context
Serverless instances share no memory, so per-key rate limits and idempotency
need shared state. Clients retry on timeouts, so the same batch can arrive
twice, possibly concurrently.

## Decision
- **Rate limit**: a token bucket per API key in `rate_limit_buckets`, updated by
  one `consume_rate_limit(key, capacity, refill_per_sec, cost)` SQL function
  that refills and decrements atomically in a single `INSERT … ON CONFLICT DO
  UPDATE … RETURNING`. Exhausted → 429 with `Retry-After`.
- **Idempotency**: `Idempotency-Key` header (client derives it from the batch's
  session ids and content hashes). `(org_id, key)` receipts store the response;
  a replay returns it unchanged. Independently, session upserts are guarded by
  `content_hash IS DISTINCT FROM`, so even without the header, replays are
  no-ops.

## Alternatives considered
- **Upstash Redis (Vercel Marketplace).** Lower latency for counters; another
  vendor and secret for self-hosters. Postgres is already in the request path.
- **Platform WAF rate limiting.** Per-IP rather than per-key; plan-dependent.
- **In-memory limits per instance.** Wrong under horizontal scale.

## Consequences
- One extra round trip per request (~a few ms in-region).
- Buckets and receipts are pruned by the retention job.

## Amendment (2026-12-18, implementation)
`consume_rate_limit` is called inside `ingest_batch`, together with the
receipt claim and the upserts, so a request is one round trip after the key
lookup rather than two. A request whose `Idempotency-Key` is still being
processed gets 409 (the client retries); the same key with a different body
gets 422. Without the header the server uses a hash of the body as the key.
Both behaviours, and that the bucket admits exactly its capacity under
concurrent requests, are tested against a real PostgreSQL 17.

## Amendment (2026-12-19, load test of the deployed API)
Calling `consume_rate_limit` inside `ingest_batch` held the row lock on the
key's bucket until the whole batch committed, so every request made with one
key ran one at a time. The k6 test against the deployment (10 requests/s of
50 sessions, one key) showed it: as soon as the database slowed, the Postgres
log filled with waits on `rate_limit_buckets` and requests queued until the
statement timeout. Admission now runs as its own transaction,
`ingest_admit` (key check, token, `last_used_at` with `SKIP LOCKED`), and the
receipt claim and upserts as a second, `ingest_write`, which never touches the
bucket. That is the extra round trip this ADR first accepted. A test on a real
PostgreSQL 17 holds one batch write open and checks that the next request with
the same key is admitted and written without waiting. `ingest_batch` remains,
as the two steps in one transaction, for callers of the old API, and will be
dropped in a later migration.
