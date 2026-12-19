-- Skry Cloud: move the membership helpers out of the API schema.
--
-- skry_is_member, skry_can_read_org, skry_is_org_admin and skry_my_role are
-- SECURITY DEFINER so row level security policies can call them without
-- recursing. In `public` PostgREST also exposed them as RPC endpoints
-- (/rest/v1/rpc/skry_is_member, ...), which Supabase's security advisor flags:
-- anyone could ask whether an org id exists or is the public demo. In a schema
-- PostgREST does not serve they stay callable from policies and functions but
-- are no longer endpoints. Policies refer to functions by oid, so moving them
-- keeps every policy working; visible_orgs names skry_my_role in its body and
-- is recreated.

create schema if not exists private;
revoke all on schema private from public;
grant usage on schema private to anon, authenticated, service_role;

alter function public.skry_is_member(uuid) set schema private;
alter function public.skry_can_read_org(uuid) set schema private;
alter function public.skry_is_org_admin(uuid) set schema private;
alter function public.skry_my_role(uuid) set schema private;

create or replace function public.visible_orgs()
returns jsonb
language sql stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'slug', o.slug,
           'name', o.name,
           'is_public_demo', o.is_public_demo,
           'retention_days', o.retention_days,
           'role', private.skry_my_role(o.id)
         ) order by o.is_public_demo, o.name), '[]'::jsonb)
  from public.orgs o;
$$;

revoke all on function public.visible_orgs() from public, anon, authenticated;
grant execute on function public.visible_orgs() to anon, authenticated, service_role;
