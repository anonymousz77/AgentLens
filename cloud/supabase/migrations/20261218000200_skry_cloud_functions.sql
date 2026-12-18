-- Skry Cloud: functions called over PostgREST RPC.
--
-- Write path (service role only): api_key_for_prefix, consume_rate_limit,
-- ingest_batch, the admin_* functions and skry_retention.
-- Read path (anon and authenticated, SECURITY INVOKER so RLS decides what is
-- visible): visible_orgs, org_session_page, org_session, org_stats.

-- ── Write path ──────────────────────────────────────────────────────────────

-- Key row for a public prefix. The caller compares sha256(secret) in constant time.
create function public.api_key_for_prefix(p_prefix text)
returns jsonb
language sql stable security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'id', k.id,
    'org_id', k.org_id,
    'secret_hash', encode(k.secret_hash, 'hex'),
    'revoked', k.revoked_at is not null
  )
  from public.api_keys k
  where k.prefix = p_prefix;
$$;

-- Token bucket: refill by elapsed time, then take p_cost if available, in one
-- INSERT ... ON CONFLICT DO UPDATE. Concurrent calls for one key serialise on
-- the row lock and each sees the previous call's result.
create function public.consume_rate_limit(
  p_key_id uuid,
  p_capacity integer,
  p_refill_per_sec double precision,
  p_cost double precision default 1
)
returns table (allowed boolean, remaining double precision, retry_after_ms integer)
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_tokens double precision;
  v_allowed boolean;
begin
  if p_capacity < 1 or p_refill_per_sec <= 0 or p_cost <= 0 then
    raise exception 'invalid rate limit parameters' using errcode = '22023';
  end if;

  insert into public.rate_limit_buckets as b (key_id, tokens, last_allowed, updated_at)
  values (
    p_key_id,
    case when p_cost <= p_capacity then p_capacity - p_cost else p_capacity end,
    p_cost <= p_capacity,
    clock_timestamp()
  )
  on conflict (key_id) do update set
    tokens = case
      when least(p_capacity::double precision,
                 b.tokens + greatest(0, extract(epoch from clock_timestamp() - b.updated_at)) * p_refill_per_sec) >= p_cost
      then least(p_capacity::double precision,
                 b.tokens + greatest(0, extract(epoch from clock_timestamp() - b.updated_at)) * p_refill_per_sec) - p_cost
      else least(p_capacity::double precision,
                 b.tokens + greatest(0, extract(epoch from clock_timestamp() - b.updated_at)) * p_refill_per_sec)
    end,
    last_allowed = least(p_capacity::double precision,
                 b.tokens + greatest(0, extract(epoch from clock_timestamp() - b.updated_at)) * p_refill_per_sec) >= p_cost,
    updated_at = greatest(b.updated_at, clock_timestamp())
  returning b.tokens, b.last_allowed into v_tokens, v_allowed;

  allowed := v_allowed;
  remaining := v_tokens;
  retry_after_ms := case when v_allowed then 0
                         else ceil((p_cost - v_tokens) / p_refill_per_sec * 1000)::integer end;
  return next;
end;
$$;

-- One ingest request: rate limit, idempotency receipt, content-hash upsert.
-- p_sessions is an array of validated summaries (the API validates and
-- computes content_hash); p_rejected lists the ids the API refused, so the
-- stored receipt is the complete response. Returns
--   {"status": 200, "body": {...}, "replayed": bool}
--   {"status": 401 | 409 | 422 | 429, ...}
create function public.ingest_batch(
  p_key_id uuid,
  p_idempotency_key text,
  p_request_hash text,
  p_sessions jsonb,
  p_rejected jsonb default '[]'::jsonb
)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_key public.api_keys%rowtype;
  v_rl record;
  v_receipt public.ingest_receipts%rowtype;
  v_inserted boolean;
  v_total integer;
  v_accepted integer;
  v_body jsonb;
begin
  select * into v_key from public.api_keys where id = p_key_id;
  if not found or v_key.revoked_at is not null then
    return jsonb_build_object('status', 401, 'error', 'invalid_api_key');
  end if;

  select * into v_rl
  from public.consume_rate_limit(v_key.id, v_key.rate_capacity, v_key.rate_refill_per_sec, 1);
  if not v_rl.allowed then
    return jsonb_build_object('status', 429, 'error', 'rate_limited',
                              'retry_after_ms', v_rl.retry_after_ms);
  end if;

  -- Throttled so concurrent requests with one key do not queue on its row.
  update public.api_keys set last_used_at = now()
  where id = v_key.id and (last_used_at is null or last_used_at < now() - interval '1 minute');

  -- Claim the key. A concurrent request with the same key blocks here until
  -- the first commits, then reads its stored response below.
  insert into public.ingest_receipts (org_id, idempotency_key, request_hash)
  values (v_key.org_id, p_idempotency_key, p_request_hash)
  on conflict (org_id, idempotency_key) do nothing
  returning true into v_inserted;

  if v_inserted is null then
    select * into v_receipt from public.ingest_receipts
    where org_id = v_key.org_id and idempotency_key = p_idempotency_key;
    if v_receipt.request_hash <> p_request_hash then
      return jsonb_build_object('status', 422, 'error', 'idempotency_key_reused');
    end if;
    if v_receipt.response is null then
      return jsonb_build_object('status', 409, 'error', 'request_in_progress');
    end if;
    return jsonb_build_object('status', 200, 'body', v_receipt.response, 'replayed', true);
  end if;

  v_total := jsonb_array_length(p_sessions);

  with incoming as (
    select * from jsonb_to_recordset(p_sessions) as s (
      id text, agent_name text, model text, started_at timestamptz, ended_at timestamptz,
      score double precision, score_status text, score_breakdown jsonb, checks jsonb,
      files_changed integer, lines_added integer, lines_removed integer,
      tokens bigint, cost_usd double precision, cost_source text, usage jsonb,
      tool_calls jsonb, regressions jsonb, regressions_count integer,
      task_redacted text, repo_fingerprint text, content_hash text
    )
  ), written as (
    insert into public.cloud_sessions as c (
      org_id, id, agent_name, model, started_at, ended_at, score, score_status,
      score_breakdown, checks, files_changed, lines_added, lines_removed,
      tokens, cost_usd, cost_source, usage, tool_calls, regressions, regressions_count,
      task_redacted, repo_fingerprint, content_hash
    )
    select v_key.org_id, i.id, i.agent_name, i.model, i.started_at, i.ended_at, i.score,
           i.score_status, coalesce(i.score_breakdown, '[]'), coalesce(i.checks, '[]'),
           coalesce(i.files_changed, 0), coalesce(i.lines_added, 0), coalesce(i.lines_removed, 0),
           i.tokens, i.cost_usd, i.cost_source, i.usage, coalesce(i.tool_calls, '[]'),
           coalesce(i.regressions, '[]'), coalesce(i.regressions_count, 0),
           i.task_redacted, i.repo_fingerprint, i.content_hash
    from incoming i
    on conflict (org_id, id) do update set
      agent_name = excluded.agent_name, model = excluded.model,
      started_at = excluded.started_at, ended_at = excluded.ended_at,
      score = excluded.score, score_status = excluded.score_status,
      score_breakdown = excluded.score_breakdown, checks = excluded.checks,
      files_changed = excluded.files_changed, lines_added = excluded.lines_added,
      lines_removed = excluded.lines_removed, tokens = excluded.tokens,
      cost_usd = excluded.cost_usd, cost_source = excluded.cost_source, usage = excluded.usage,
      tool_calls = excluded.tool_calls, regressions = excluded.regressions,
      regressions_count = excluded.regressions_count, task_redacted = excluded.task_redacted,
      repo_fingerprint = excluded.repo_fingerprint, content_hash = excluded.content_hash,
      updated_at = now()
    where c.content_hash is distinct from excluded.content_hash
    returning 1
  )
  select count(*) into v_accepted from written;

  v_body := jsonb_build_object(
    'accepted', v_accepted,
    'unchanged', v_total - v_accepted,
    'rejected', coalesce(p_rejected, '[]'::jsonb)
  );
  update public.ingest_receipts set response = v_body
  where org_id = v_key.org_id and idempotency_key = p_idempotency_key;

  return jsonb_build_object('status', 200, 'body', v_body, 'replayed', false);
end;
$$;

create function public.skry_health()
returns jsonb
language sql stable
set search_path = ''
as $$
  select jsonb_build_object('ok', true, 'now', now());
$$;

-- Deletes sessions older than each org's retention, receipts older than 7
-- days and buckets idle for a day (an idle bucket is full anyway).
create function public.skry_retention()
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_sessions integer;
  v_receipts integer;
  v_buckets integer;
begin
  delete from public.cloud_sessions c
  using public.orgs o
  where c.org_id = o.id and c.started_at < now() - make_interval(days => o.retention_days);
  get diagnostics v_sessions = row_count;

  delete from public.ingest_receipts where created_at < now() - interval '7 days';
  get diagnostics v_receipts = row_count;

  delete from public.rate_limit_buckets where updated_at < now() - interval '1 day';
  get diagnostics v_buckets = row_count;

  return jsonb_build_object('sessions', v_sessions, 'receipts', v_receipts, 'buckets', v_buckets);
end;
$$;

-- ── Administration (service role: cloud/scripts/admin.ts) ───────────────────

create function public.admin_create_org(
  p_slug text,
  p_name text,
  p_retention_days integer default 90,
  p_public_demo boolean default false
)
returns jsonb
language sql volatile security definer
set search_path = ''
as $$
  insert into public.orgs (slug, name, retention_days, is_public_demo)
  values (p_slug, p_name, p_retention_days, p_public_demo)
  returning jsonb_build_object('id', id, 'slug', slug, 'name', name,
                               'retention_days', retention_days, 'is_public_demo', is_public_demo);
$$;

-- Creates a key and returns its plaintext. This is the only time it exists
-- outside the caller: the table keeps the prefix and sha256(secret).
create function public.create_api_key(
  p_org_slug text,
  p_name text,
  p_rate_capacity integer default 60,
  p_rate_refill_per_sec double precision default 1
)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_org uuid;
  v_prefix text;
  v_secret text;
  v_id uuid;
begin
  select id into v_org from public.orgs where slug = p_org_slug;
  if v_org is null then
    raise exception 'unknown org %', p_org_slug using errcode = 'P0002';
  end if;
  -- gen_random_uuid() draws from the server's strong random source; two
  -- UUIDs give 244 random bits once the version and variant bits are dropped.
  v_prefix := substr(replace(gen_random_uuid()::text, '-', ''), 1, 12);
  v_secret := replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
  insert into public.api_keys (org_id, name, prefix, secret_hash, rate_capacity, rate_refill_per_sec)
  values (v_org, p_name, v_prefix, sha256(convert_to(v_secret, 'UTF8')), p_rate_capacity, p_rate_refill_per_sec)
  returning id into v_id;
  return jsonb_build_object('id', v_id, 'prefix', v_prefix, 'key', 'skry_' || v_prefix || '_' || v_secret);
end;
$$;

create function public.revoke_api_key(p_prefix text)
returns boolean
language sql volatile security definer
set search_path = ''
as $$
  with r as (
    update public.api_keys set revoked_at = now()
    where prefix = p_prefix and revoked_at is null
    returning 1
  )
  select exists (select 1 from r);
$$;

create function public.admin_add_member(p_org_slug text, p_email text, p_role text default 'member')
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_org uuid;
  v_user uuid;
begin
  select id into v_org from public.orgs where slug = p_org_slug;
  if v_org is null then
    raise exception 'unknown org %', p_org_slug using errcode = 'P0002';
  end if;
  select id into v_user from auth.users where lower(email) = lower(p_email);
  if v_user is null then
    raise exception 'no user with that email has signed in yet' using errcode = 'P0002';
  end if;
  insert into public.org_members (org_id, user_id, role) values (v_org, v_user, p_role)
  on conflict (org_id, user_id) do update set role = excluded.role;
  return jsonb_build_object('org_id', v_org, 'user_id', v_user, 'role', p_role);
end;
$$;

-- ── Read path (RLS applies: SECURITY INVOKER) ───────────────────────────────

create function public.visible_orgs()
returns jsonb
language sql stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'slug', o.slug,
           'name', o.name,
           'is_public_demo', o.is_public_demo,
           'retention_days', o.retention_days,
           'role', public.skry_my_role(o.id)
         ) order by o.is_public_demo, o.name), '[]'::jsonb)
  from public.orgs o;
$$;

-- The list row the dashboard's session table shows (SessionSummary).
create function public.skry_session_row(c public.cloud_sessions)
returns jsonb
language sql immutable
set search_path = ''
as $$
  select jsonb_build_object(
    'id', c.id,
    'agent_name', c.agent_name,
    'started_at', c.started_at,
    'ended_at', c.ended_at,
    'score', c.score,
    'files_changed', c.files_changed,
    'lines_added', c.lines_added,
    'lines_removed', c.lines_removed,
    'regressions_count', c.regressions_count,
    'task', c.task_redacted,
    'cost_estimated', case when c.cost_source = 'estimated' then 1 else 0 end
  );
$$;

-- One page of an org's sessions, sorted and filtered as the CLI's dashboard
-- API does (src/api/paging.ts): by `sort` then id in the same direction,
-- missing values lowest; `q` matches the agent name or session id.
create function public.org_session_page(
  p_org text,
  p_limit integer default 100,
  p_offset integer default 0,
  p_sort text default 'started_at',
  p_dir text default 'desc',
  p_q text default ''
)
returns jsonb
language plpgsql stable
set search_path = ''
as $$
declare
  v_org uuid;
  v_sort text;
  v_dir text;
  v_nulls text;
  v_needle text;
  v_total integer;
  v_matched integer;
  v_rows jsonb;
begin
  select id into v_org from public.orgs where slug = p_org;
  if v_org is null then
    return null;
  end if;

  v_sort := case when p_sort in ('started_at', 'score', 'files_changed', 'lines_added', 'regressions_count')
                 then p_sort else 'started_at' end;
  v_dir := case when p_dir = 'asc' then 'asc' else 'desc' end;
  v_nulls := case when v_dir = 'asc' then 'nulls first' else 'nulls last' end;
  v_needle := lower(coalesce(p_q, ''));

  select count(*) into v_total from public.cloud_sessions where org_id = v_org;
  select count(*) into v_matched from public.cloud_sessions c
  where c.org_id = v_org
    and (v_needle = '' or strpos(lower(coalesce(c.agent_name, '')), v_needle) > 0
         or strpos(lower(c.id), v_needle) > 0);

  execute format(
    'select coalesce(jsonb_agg(public.skry_session_row(p) order by p.%1$I %2$s %3$s, p.id %2$s), ''[]''::jsonb)
       from (select c.* from public.cloud_sessions c
             where c.org_id = $1
               and ($2 = '''' or strpos(lower(coalesce(c.agent_name, '''')), $2) > 0
                    or strpos(lower(c.id), $2) > 0)
             order by c.%1$I %2$s %3$s, c.id %2$s
             limit $3 offset $4) p',
    v_sort, v_dir, v_nulls)
  into v_rows
  using v_org, v_needle, greatest(1, least(coalesce(p_limit, 100), 500)), greatest(0, coalesce(p_offset, 0));

  return jsonb_build_object('sessions', v_rows, 'total', v_total, 'matched', v_matched,
                            'offset', greatest(0, coalesce(p_offset, 0)),
                            'limit', greatest(1, least(coalesce(p_limit, 100), 500)));
end;
$$;

create function public.org_session(p_org text, p_id text)
returns jsonb
language sql stable
set search_path = ''
as $$
  select jsonb_build_object(
    'id', c.id, 'agent_name', c.agent_name, 'model', c.model,
    'started_at', c.started_at, 'ended_at', c.ended_at,
    'score', c.score, 'score_status', c.score_status, 'score_breakdown', c.score_breakdown,
    'checks', c.checks, 'files_changed', c.files_changed, 'lines_added', c.lines_added,
    'lines_removed', c.lines_removed, 'tokens', c.tokens, 'cost_usd', c.cost_usd,
    'cost_source', c.cost_source, 'usage', c.usage, 'tool_calls', c.tool_calls,
    'regressions', c.regressions, 'task', c.task_redacted,
    'repo_fingerprint', c.repo_fingerprint, 'ingested_at', c.ingested_at, 'updated_at', c.updated_at
  )
  from public.cloud_sessions c
  join public.orgs o on o.id = c.org_id
  where o.slug = p_org and c.id = p_id;
$$;

-- Org-wide figures for the overview (AgentStats). The two series hold the
-- most recent 2,000 sessions, oldest first, as the charts read them.
create function public.org_stats(p_org text)
returns jsonb
language plpgsql stable
set search_path = ''
as $$
declare
  v_org uuid;
  v_agg record;
  v_series record;
begin
  select id into v_org from public.orgs where slug = p_org;
  if v_org is null then
    return null;
  end if;

  select count(*) as n, avg(score) as avg_score, coalesce(sum(regressions_count), 0) as regressions,
         avg(cost_usd) as avg_cost, avg(tokens) as avg_tokens
  into v_agg
  from public.cloud_sessions where org_id = v_org;

  select
    coalesce(jsonb_agg(jsonb_build_object('started_at', r.started_at, 'score', r.score)
                       order by r.started_at, r.id), '[]'::jsonb) as scores,
    coalesce(jsonb_agg(jsonb_build_object('started_at', r.started_at, 'coverage_pct', r.coverage_pct)
                       order by r.started_at, r.id), '[]'::jsonb) as coverage
  into v_series
  from (
    select c.id, c.started_at, c.score,
           -- As the CLI reads it: the final coverage check's figure, else
           -- the coverage a final test run reported.
           case when exists (select 1 from jsonb_array_elements(c.checks) e
                             where e ->> 'phase' = 'final' and e ->> 'kind' = 'coverage')
                then (select (e ->> 'coverage_pct')::double precision
                      from jsonb_array_elements(c.checks) e
                      where e ->> 'phase' = 'final' and e ->> 'kind' = 'coverage'
                      limit 1)
                else (select (e ->> 'coverage_pct')::double precision
                      from jsonb_array_elements(c.checks) e
                      where e ->> 'phase' = 'final' and e ->> 'kind' = 'test'
                        and jsonb_typeof(e -> 'coverage_pct') = 'number'
                      limit 1)
           end as coverage_pct
    from public.cloud_sessions c
    where c.org_id = v_org
    order by c.started_at desc, c.id desc
    limit 2000
  ) r;

  return jsonb_build_object(
    'sessions_count', v_agg.n,
    'avg_score', v_agg.avg_score,
    'total_regressions_caught', v_agg.regressions,
    'avg_cost_usd', v_agg.avg_cost,
    'avg_tokens', v_agg.avg_tokens,
    'score_over_time', v_series.scores,
    'coverage_over_time', v_series.coverage
  );
end;
$$;

-- ── Execute grants ──────────────────────────────────────────────────────────
-- Functions are executable by PUBLIC by default, and Supabase's default
-- privileges also grant them to anon and authenticated directly; revoke both.

revoke all on function public.api_key_for_prefix(text) from public, anon, authenticated;
revoke all on function public.consume_rate_limit(uuid, integer, double precision, double precision) from public, anon, authenticated;
revoke all on function public.ingest_batch(uuid, text, text, jsonb, jsonb) from public, anon, authenticated;
revoke all on function public.skry_health() from public, anon, authenticated;
revoke all on function public.skry_retention() from public, anon, authenticated;
revoke all on function public.admin_create_org(text, text, integer, boolean) from public, anon, authenticated;
revoke all on function public.create_api_key(text, text, integer, double precision) from public, anon, authenticated;
revoke all on function public.revoke_api_key(text) from public, anon, authenticated;
revoke all on function public.admin_add_member(text, text, text) from public, anon, authenticated;
revoke all on function public.visible_orgs() from public, anon, authenticated;
revoke all on function public.skry_session_row(public.cloud_sessions) from public, anon, authenticated;
revoke all on function public.org_session_page(text, integer, integer, text, text, text) from public, anon, authenticated;
revoke all on function public.org_session(text, text) from public, anon, authenticated;
revoke all on function public.org_stats(text) from public, anon, authenticated;

grant execute on function public.api_key_for_prefix(text) to service_role;
grant execute on function public.consume_rate_limit(uuid, integer, double precision, double precision) to service_role;
grant execute on function public.ingest_batch(uuid, text, text, jsonb, jsonb) to service_role;
grant execute on function public.skry_health() to service_role;
grant execute on function public.skry_retention() to service_role;
grant execute on function public.admin_create_org(text, text, integer, boolean) to service_role;
grant execute on function public.create_api_key(text, text, integer, double precision) to service_role;
grant execute on function public.revoke_api_key(text) to service_role;
grant execute on function public.admin_add_member(text, text, text) to service_role;

grant execute on function public.visible_orgs() to anon, authenticated, service_role;
grant execute on function public.skry_session_row(public.cloud_sessions) to anon, authenticated, service_role;
grant execute on function public.org_session_page(text, integer, integer, text, text, text) to anon, authenticated, service_role;
grant execute on function public.org_session(text, text) to anon, authenticated, service_role;
grant execute on function public.org_stats(text) to anon, authenticated, service_role;
