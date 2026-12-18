-- Skry Cloud: tables, row level security and grants.
--
-- Design of record: docs/DESIGN.md §5.10 and §6.2, ADR-0007, ADR-0008, ADR-0009.
-- Every table has RLS enabled. Members read their own orgs' rows; anyone may
-- read an org flagged as the public demo; nothing outside the service role
-- writes. The roles anon, authenticated and service_role and the auth schema
-- are provided by Supabase.

create table public.orgs (
  id              uuid primary key default gen_random_uuid(),
  slug            text not null unique
                    check (slug ~ '^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$'),
  name            text not null check (char_length(name) between 1 and 100),
  retention_days  integer not null default 90 check (retention_days between 1 and 3650),
  is_public_demo  boolean not null default false,
  created_at      timestamptz not null default now()
);

create table public.org_members (
  org_id      uuid not null references public.orgs (id) on delete cascade,
  user_id     uuid not null references auth.users (id) on delete cascade,
  role        text not null default 'member' check (role in ('owner', 'admin', 'member')),
  created_at  timestamptz not null default now(),
  primary key (org_id, user_id)
);
create index org_members_user_idx on public.org_members (user_id);

-- API keys look like skry_<prefix>_<secret>. Only the public prefix and
-- sha256(secret) are stored; the plaintext is returned once, at creation.
create table public.api_keys (
  id                   uuid primary key default gen_random_uuid(),
  org_id               uuid not null references public.orgs (id) on delete cascade,
  name                 text not null check (char_length(name) between 1 and 100),
  prefix               text not null unique check (prefix ~ '^[0-9a-f]{12}$'),
  secret_hash          bytea not null check (octet_length(secret_hash) = 32),
  rate_capacity        integer not null default 60 check (rate_capacity between 1 and 100000),
  rate_refill_per_sec  double precision not null default 1
                         check (rate_refill_per_sec > 0 and rate_refill_per_sec <= 10000),
  created_at           timestamptz not null default now(),
  last_used_at         timestamptz,
  revoked_at           timestamptz
);
create index api_keys_org_idx on public.api_keys (org_id);

-- Session summaries (ADR-0008): scores, check counts, diff statistics, effort,
-- regression descriptions. Never patches, raw output or file paths.
create table public.cloud_sessions (
  org_id             uuid not null references public.orgs (id) on delete cascade,
  id                 text not null check (char_length(id) between 1 and 64),
  agent_name         text check (char_length(agent_name) <= 64),
  model              text check (char_length(model) <= 128),
  started_at         timestamptz not null,
  ended_at           timestamptz,
  score              double precision check (score between 0 and 100),
  score_status       text check (char_length(score_status) <= 32),
  score_breakdown    jsonb not null default '[]'::jsonb,
  checks             jsonb not null default '[]'::jsonb,
  files_changed      integer not null default 0 check (files_changed >= 0),
  lines_added        integer not null default 0 check (lines_added >= 0),
  lines_removed      integer not null default 0 check (lines_removed >= 0),
  tokens             bigint check (tokens >= 0),
  cost_usd           double precision check (cost_usd >= 0),
  cost_source        text check (char_length(cost_source) <= 16),
  usage              jsonb,
  tool_calls         jsonb not null default '[]'::jsonb,
  regressions        jsonb not null default '[]'::jsonb,
  regressions_count  integer not null default 0 check (regressions_count >= 0),
  task_redacted      text check (char_length(task_redacted) <= 2000),
  repo_fingerprint   text check (char_length(repo_fingerprint) <= 80),
  content_hash       text not null check (content_hash ~ '^[0-9a-f]{64}$'),
  ingested_at        timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  primary key (org_id, id)
);
create index cloud_sessions_org_started_idx on public.cloud_sessions (org_id, started_at desc);

-- Idempotency receipts (ADR-0009): a replayed batch returns the stored response.
create table public.ingest_receipts (
  org_id           uuid not null references public.orgs (id) on delete cascade,
  idempotency_key  text not null check (char_length(idempotency_key) between 8 and 200),
  request_hash     text not null check (request_hash ~ '^[0-9a-f]{64}$'),
  response         jsonb,
  created_at       timestamptz not null default now(),
  primary key (org_id, idempotency_key)
);
create index ingest_receipts_created_idx on public.ingest_receipts (created_at);

-- Token bucket per API key (ADR-0009).
create table public.rate_limit_buckets (
  key_id        uuid primary key references public.api_keys (id) on delete cascade,
  tokens        double precision not null,
  last_allowed  boolean not null,
  updated_at    timestamptz not null
);

-- ── Membership helpers ──────────────────────────────────────────────────────
-- SECURITY DEFINER so policies on org_members do not recurse into themselves.

create function public.skry_is_member(p_org uuid)
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.org_members m
    where m.org_id = p_org and m.user_id = (select auth.uid())
  );
$$;

create function public.skry_can_read_org(p_org uuid)
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.orgs o
    where o.id = p_org
      and (o.is_public_demo
           or exists (select 1 from public.org_members m
                      where m.org_id = o.id and m.user_id = (select auth.uid())))
  );
$$;

create function public.skry_is_org_admin(p_org uuid)
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.org_members m
    where m.org_id = p_org and m.user_id = (select auth.uid()) and m.role in ('owner', 'admin')
  );
$$;

-- The caller's role in an org, or null.
create function public.skry_my_role(p_org uuid)
returns text
language sql stable security definer
set search_path = ''
as $$
  select m.role from public.org_members m
  where m.org_id = p_org and m.user_id = (select auth.uid());
$$;

revoke all on function public.skry_is_member(uuid) from public, anon, authenticated;
revoke all on function public.skry_my_role(uuid) from public, anon, authenticated;
grant execute on function public.skry_my_role(uuid) to anon, authenticated, service_role;
revoke all on function public.skry_can_read_org(uuid) from public, anon, authenticated;
revoke all on function public.skry_is_org_admin(uuid) from public, anon, authenticated;
grant execute on function public.skry_is_member(uuid) to anon, authenticated, service_role;
grant execute on function public.skry_can_read_org(uuid) to anon, authenticated, service_role;
grant execute on function public.skry_is_org_admin(uuid) to anon, authenticated, service_role;

-- ── Row level security ──────────────────────────────────────────────────────

alter table public.orgs               enable row level security;
alter table public.org_members        enable row level security;
alter table public.api_keys           enable row level security;
alter table public.cloud_sessions     enable row level security;
alter table public.ingest_receipts    enable row level security;
alter table public.rate_limit_buckets enable row level security;

-- Supabase grants every table in public to anon and authenticated by default;
-- take that back and grant only what the policies below are meant to allow.
revoke all on table public.orgs, public.org_members, public.api_keys, public.cloud_sessions,
  public.ingest_receipts, public.rate_limit_buckets from anon, authenticated;
grant all on table public.orgs, public.org_members, public.api_keys, public.cloud_sessions,
  public.ingest_receipts, public.rate_limit_buckets to service_role;

grant select on table public.orgs to anon, authenticated;
create policy orgs_read on public.orgs
  for select to anon, authenticated
  using (is_public_demo or public.skry_is_member(id));

grant select on table public.org_members to authenticated;
create policy org_members_read on public.org_members
  for select to authenticated
  using (user_id = (select auth.uid()) or public.skry_is_member(org_id));

-- Admins see their org's keys, but never the hash: no column grant on secret_hash.
grant select (id, org_id, name, prefix, rate_capacity, rate_refill_per_sec, created_at,
  last_used_at, revoked_at) on table public.api_keys to authenticated;
create policy api_keys_admin_read on public.api_keys
  for select to authenticated
  using (public.skry_is_org_admin(org_id));

grant select on table public.cloud_sessions to anon, authenticated;
create policy cloud_sessions_read on public.cloud_sessions
  for select to anon, authenticated
  using (public.skry_can_read_org(org_id));

-- ingest_receipts and rate_limit_buckets: RLS on, no policy, no grant —
-- reachable only by the service role.
