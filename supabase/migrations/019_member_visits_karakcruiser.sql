-- What the scan history says about each of Karak Cruiser's customers, for the
-- owner's dashboard: the Visits, Free drinks and Last visit columns of its
-- customer list. The same function as 016_member_visits.sql (La Bottega's),
-- which says what it returns and what counts as a visit, over this cafe's own
-- tables.
--
-- For Karak Cruiser's project only (017 is Orto's and 018 Bistro 804's, each for its own database). It runs
-- as the caller, like the cafe's other functions, so the policies on its
-- tables still apply: the site's public key plus its own x-tenant-key, checked
-- by karakcruiser_access_ok() (see 014_karak_cruiser.sql). Without the key it answers {}.
-- Without this function the dashboard still works: those columns show a dash.

create or replace function public.karakcruiser_member_visits(tz text default 'Europe/London')
returns jsonb
language sql stable as $$
  with keys as (
    select m.id, m.id::text as key from public.karakcruiser_members m
    union all
    select m.id, m.passkit_member_id from public.karakcruiser_members m where m.passkit_member_id is not null
  ),
  per as (
    select k.id,
           count(distinct (e.occurred_at at time zone tz)::date) as visits,
           count(*) filter (where e.action = 'redeem') as redeems,
           max(e.occurred_at) filter (where e.action = 'add') as last_add,
           max(e.occurred_at) as last_at
      from public.karakcruiser_scan_events e
      join keys k on k.key = e.member_id
     where e.action in ('add', 'redeem')
     group by k.id
  )
  select coalesce(jsonb_object_agg(p.id::text, jsonb_build_array(p.visits, p.redeems, p.last_add, p.last_at)), '{}'::jsonb)
    from per p
$$;

revoke all on function public.karakcruiser_member_visits(text) from public, authenticated;
grant execute on function public.karakcruiser_member_visits(text) to anon, service_role;
