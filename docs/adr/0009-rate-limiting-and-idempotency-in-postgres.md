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
