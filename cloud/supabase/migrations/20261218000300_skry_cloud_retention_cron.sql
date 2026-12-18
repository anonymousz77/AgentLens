-- Skry Cloud: schedule the daily retention job with pg_cron (ADR-0007).
--
-- On Supabase, enable the extension first (Dashboard → Integrations → Cron,
-- or `create extension if not exists pg_cron;`). Where pg_cron is not
-- installed at all (a plain Postgres used for tests), this migration only
-- logs a notice; run `select public.skry_retention();` from any scheduler.

do $$
begin
  if not exists (select 1 from pg_extension where extname = 'pg_cron')
     and exists (select 1 from pg_available_extensions where name = 'pg_cron') then
    begin
      create extension pg_cron;
    exception when others then
      raise notice 'pg_cron is available but could not be created here (%); enable it from the dashboard and re-run this migration', sqlerrm;
    end;
  end if;

  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    -- cron.schedule with a job name replaces an existing job of that name.
    perform cron.schedule('skry-retention', '17 3 * * *', 'select public.skry_retention()');
  else
    raise notice 'pg_cron is not installed: skry-retention was not scheduled';
  end if;
end;
$$;
