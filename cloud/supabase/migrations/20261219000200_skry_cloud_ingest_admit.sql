-- Skry Cloud: admit an ingest request in its own short transaction.
--
-- ingest_batch took the key's rate-limit token and then wrote the batch in one
-- transaction, so the row lock on the key's bucket was held until the batch
-- committed: every request made with one key ran one at a time. A load test
-- against the deployed API (10 requests/s of 50 sessions, one key) showed it:
-- once the database slowed, waits on rate_limit_buckets queued requests until
-- they hit the statement timeout.
--
-- The API now makes two calls, each its own transaction:
--   ingest_admit  key check, rate-limit token, last_used_at (milliseconds of locking)
--   ingest_write  idempotency receipt and the batch upsert (no lock on the bucket)
-- ingest_batch stays for callers of the old API, as admit plus write in one
-- transaction; it will be dropped by a later migration.

create function public.ingest_admit(p_key_id uuid)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_key public.api_keys%rowtype;
  v_rl record;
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

  -- At most once a minute, and never waiting: a concurrent request that holds
  -- the key row is already recording the same thing.
  update public.api_keys set last_used_at = now()
  where id = (select k.id from public.api_keys k
              where k.id = v_key.id and (k.last_used_at is null or k.last_used_at < now() - interval '1 minute')
              for update skip locked);

  return jsonb_build_object('status', 200);
end;
$$;

-- The write half: call only after ingest_admit returned 200 for this key.
create function public.ingest_write(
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
  v_org uuid;
  v_receipt public.ingest_receipts%rowtype;
  v_inserted boolean;
  v_total integer;
  v_accepted integer;
  v_body jsonb;
begin
  -- A key revoked between the two calls writes nothing.
  select org_id into v_org from public.api_keys where id = p_key_id and revoked_at is null;
  if v_org is null then
    return jsonb_build_object('status', 401, 'error', 'invalid_api_key');
  end if;

  -- Claim the idempotency key. A concurrent request with the same key blocks
  -- here until the first commits, then reads its stored response below.
  insert into public.ingest_receipts (org_id, idempotency_key, request_hash)
  values (v_org, p_idempotency_key, p_request_hash)
  on conflict (org_id, idempotency_key) do nothing
  returning true into v_inserted;

  if v_inserted is null then
    select * into v_receipt from public.ingest_receipts
    where org_id = v_org and idempotency_key = p_idempotency_key;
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
    select v_org, i.id, i.agent_name, i.model, i.started_at, i.ended_at, i.score,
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
  where org_id = v_org and idempotency_key = p_idempotency_key;

  return jsonb_build_object('status', 200, 'body', v_body, 'replayed', false);
end;
$$;

-- Old single-call API: the same two steps in one transaction.
create or replace function public.ingest_batch(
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
  v_admit jsonb;
begin
  v_admit := public.ingest_admit(p_key_id);
  if (v_admit ->> 'status')::integer <> 200 then
    return v_admit;
  end if;
  return public.ingest_write(p_key_id, p_idempotency_key, p_request_hash, p_sessions, p_rejected);
end;
$$;

revoke all on function public.ingest_admit(uuid) from public, anon, authenticated;
revoke all on function public.ingest_write(uuid, text, text, jsonb, jsonb) from public, anon, authenticated;
revoke all on function public.ingest_batch(uuid, text, text, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.ingest_admit(uuid) to service_role;
grant execute on function public.ingest_write(uuid, text, text, jsonb, jsonb) to service_role;
grant execute on function public.ingest_batch(uuid, text, text, jsonb, jsonb) to service_role;
