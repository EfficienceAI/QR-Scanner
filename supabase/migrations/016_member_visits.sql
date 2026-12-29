-- What the scan history says about each customer, for the owner's dashboard
-- (loadVisits in lib/dashboard-data.js): the Visits, Free drinks and Last
-- visit columns of its customer list.
--
-- It answers with one JSON value, so it is one request however many customers
-- there are (PostgREST stops a set of rows at 1,000):
--
--   { "<members.id>": [visits, free drinks, last stamp, last visit], ... }
--
--   visits       days, on the shop's clock, on which they were given a stamp
--                or claimed a free drink. Two scans on one day are one visit.
--   free drinks  'redeem' rows
--   last stamp   the newest 'add'
--   last visit   the newest 'add' or 'redeem'
--
-- A customer with nothing in the history is left out, and the code reads that
-- as 0. A stamp added on the dashboard counts like one at the till (CLAUDE.md,
-- "A change counts as a stamp"). Lookups and points taken off are not visits.
--
-- Rows are found under either id a customer has had: an imported customer's
-- PassKit-era rows are keyed on the PassKit id (see listMemberEvents in
-- lib/ledger.js). Both ids land on the one customer, so a day with a scan
-- under each is still one visit.
--
-- For La Bottega's project only (017 is Orto's, 018 Bistro 804's and 019 Karak
-- Cruiser's, each for its own database). Service role only, like the tables it
-- reads. Without this function the dashboard still works: those columns show
-- a dash.

create or replace function public.member_visits(tz text default 'Europe/London')
returns jsonb
language sql stable as $$
  with keys as (
    select m.id, m.id::text as key from public.members m
    union all
    select m.id, m.passkit_member_id from public.members m where m.passkit_member_id is not null
  ),
  per as (
    select k.id,
           count(distinct (e.occurred_at at time zone tz)::date) as visits,
           count(*) filter (where e.action = 'redeem') as redeems,
           max(e.occurred_at) filter (where e.action = 'add') as last_add,
           max(e.occurred_at) as last_at
      from public.scan_events e
      join keys k on k.key = e.member_id
     where e.action in ('add', 'redeem')
     group by k.id
  )
  select coalesce(jsonb_object_agg(p.id::text, jsonb_build_array(p.visits, p.redeems, p.last_add, p.last_at)), '{}'::jsonb)
    from per p
$$;

revoke all on function public.member_visits(text) from public, anon, authenticated;
grant execute on function public.member_visits(text) to service_role;
