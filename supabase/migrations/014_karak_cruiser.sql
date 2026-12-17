-- Karak Cruiser (Leeds, The Light): the fourth cafe.
--
-- The same arrangement as 008_orto_cafe.sql and 009_bistro_804.sql, under a
-- `karakcruiser_` prefix: its own tables and functions, reached with the
-- project's public key plus a secret of its own (DB_ACCESS_KEY, sent as
-- `x-tenant-key`) whose SHA-256 is held in karakcruiser_private.access. The
-- hash is inserted separately, never committed.
--
-- For the cafe's own database, not La Bottega's.

create schema if not exists karakcruiser_private;
revoke all on schema karakcruiser_private from public, anon, authenticated;

create table if not exists karakcruiser_private.access (
  id        integer primary key default 1 check (id = 1),
  key_hash  text not null,
  set_at    timestamptz not null default now()
);

create or replace function public.karakcruiser_access_ok()
returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from karakcruiser_private.access a
     where a.key_hash = encode(sha256(convert_to(
             coalesce(nullif(current_setting('request.headers', true), '')::json ->> 'x-tenant-key', ''), 'UTF8')), 'hex')
  )
$$;
revoke all on function public.karakcruiser_access_ok() from public;
grant execute on function public.karakcruiser_access_ok() to anon, service_role;

-- ---- the scan ledger ----
create table if not exists public.karakcruiser_scan_events (
  id           bigint generated always as identity primary key,
  occurred_at  timestamptz not null default now(),
  action       text not null check (action in ('lookup', 'add', 'remove', 'redeem')),
  points       integer default 0,
  member_id    text,
  source       text not null default 'scanner',
  external_id  text unique,
  created_at   timestamptz not null default now()
);
create index if not exists karakcruiser_scan_events_occurred_at_idx on public.karakcruiser_scan_events (occurred_at desc);
create index if not exists karakcruiser_scan_events_action_idx on public.karakcruiser_scan_events (action, occurred_at desc);
create index if not exists karakcruiser_scan_events_member_idx on public.karakcruiser_scan_events (member_id, occurred_at desc);

-- ---- members and Apple Wallet registrations ----
create table if not exists public.karakcruiser_members (
  id                  uuid primary key default gen_random_uuid(),
  full_name           text not null,
  email               text,
  email_norm          text generated always as (lower(btrim(email))) stored,
  phone               text,
  points              integer not null default 0 check (points >= 0),
  status              text not null default 'active' check (status in ('active', 'disabled')),
  source              text not null default 'join' check (source in ('join', 'passkit-import', 'staff')),
  passkit_member_id   text unique,
  pass_serial         text not null unique,
  pass_auth_token     text not null,
  download_token      text not null,
  pass_updated_at     timestamptz not null default now(),
  consent_marketing   boolean not null default false,
  last_visit_at       timestamptz,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  gwallet_object_id   text unique,
  gwallet_updated_at  timestamptz,
  recovery_code_hash  text,
  recovery_expires_at timestamptz,
  recovery_attempts   integer not null default 0,
  recovery_sent_at    timestamptz
);
create unique index if not exists karakcruiser_members_email_norm_idx on public.karakcruiser_members (email_norm) where email_norm is not null;
create index if not exists karakcruiser_members_phone_idx on public.karakcruiser_members (phone) where phone is not null;
create index if not exists karakcruiser_members_pass_updated_idx on public.karakcruiser_members (pass_updated_at desc);

create table if not exists public.karakcruiser_pass_registrations (
  device_library_id text not null,
  pass_serial       text not null references public.karakcruiser_members (pass_serial) on delete cascade,
  push_token        text not null,
  created_at        timestamptz not null default now(),
  primary key (device_library_id, pass_serial)
);
create index if not exists karakcruiser_pass_registrations_serial_idx on public.karakcruiser_pass_registrations (pass_serial);

-- ---- who may touch them ----
alter table public.karakcruiser_scan_events enable row level security;
alter table public.karakcruiser_members enable row level security;
alter table public.karakcruiser_pass_registrations enable row level security;
revoke all on public.karakcruiser_scan_events, public.karakcruiser_members, public.karakcruiser_pass_registrations from anon, authenticated;
grant select, insert, update, delete on public.karakcruiser_scan_events, public.karakcruiser_members, public.karakcruiser_pass_registrations to anon;

drop policy if exists karakcruiser_tenant on public.karakcruiser_scan_events;
drop policy if exists karakcruiser_tenant on public.karakcruiser_members;
drop policy if exists karakcruiser_tenant on public.karakcruiser_pass_registrations;
create policy karakcruiser_tenant on public.karakcruiser_scan_events for all to anon
  using ((select public.karakcruiser_access_ok())) with check ((select public.karakcruiser_access_ok()));
create policy karakcruiser_tenant on public.karakcruiser_members for all to anon
  using ((select public.karakcruiser_access_ok())) with check ((select public.karakcruiser_access_ok()));
create policy karakcruiser_tenant on public.karakcruiser_pass_registrations for all to anon
  using ((select public.karakcruiser_access_ok())) with check ((select public.karakcruiser_access_ok()));

-- ---- functions (all run as the caller, so the policies above still apply) ----
create or replace function public.karakcruiser_adjust_member_points(p_member uuid, p_delta integer)
returns table (points integer)
language plpgsql as $$
declare v_points integer;
begin
  update public.karakcruiser_members m
     set points = m.points + p_delta,
         updated_at = now(),
         pass_updated_at = now(),
         last_visit_at = case when p_delta > 0 then now() else m.last_visit_at end
   where m.id = p_member and m.status = 'active' and m.points + p_delta >= 0
   returning m.points into v_points;
  if v_points is null then
    if exists (select 1 from public.karakcruiser_members where id = p_member and status = 'active') then
      raise exception 'insufficient_points' using errcode = 'P0001';
    end if;
    raise exception 'member_not_found' using errcode = 'P0002';
  end if;
  return query select v_points;
end
$$;

create or replace function public.karakcruiser_pass_updated_serials(p_device text, p_since timestamptz)
returns table (serial text, updated_at timestamptz)
language sql stable as $$
  select m.pass_serial, m.pass_updated_at
    from public.karakcruiser_pass_registrations r
    join public.karakcruiser_members m on m.pass_serial = r.pass_serial
   where r.device_library_id = p_device
     and (p_since is null or m.pass_updated_at > p_since)
   order by m.pass_updated_at
$$;

create or replace function public.karakcruiser_scan_series(bucket text, from_ts timestamptz, to_ts timestamptz, tz text default 'Europe/London')
returns table (bucket_start timestamptz, scans bigint, adds bigint, redeems bigint, points_stamped bigint, points_burned bigint)
language plpgsql stable as $$
begin
  if bucket not in ('hour', 'day', 'week', 'month') then
    raise exception 'bucket must be hour, day, week or month';
  end if;
  return query
    select
      (date_trunc(bucket, e.occurred_at at time zone tz) at time zone tz) as bucket_start,
      count(*) filter (where e.action = 'lookup') as scans,
      count(*) filter (where e.action = 'add') as adds,
      count(*) filter (where e.action = 'redeem') as redeems,
      coalesce(sum(e.points) filter (where e.action = 'add'), 0)::bigint as points_stamped,
      coalesce(sum(e.points) filter (where e.action in ('remove', 'redeem')), 0)::bigint as points_burned
    from public.karakcruiser_scan_events e
    where e.occurred_at >= from_ts and e.occurred_at < to_ts
    group by 1
    order by 1;
end
$$;

create or replace function public.karakcruiser_scan_totals(tz text default 'Europe/London')
returns table (today bigint, total bigint, first_at timestamptz, live_since timestamptz)
language sql stable as $$
  select
    count(*) filter (where action = 'lookup'
                       and occurred_at >= (date_trunc('day', now() at time zone tz) at time zone tz)) as today,
    count(*) filter (where action = 'lookup') as total,
    min(occurred_at) as first_at,
    min(occurred_at) filter (where source = 'scanner') as live_since
  from public.karakcruiser_scan_events
$$;

revoke all on function
  public.karakcruiser_adjust_member_points(uuid, integer),
  public.karakcruiser_pass_updated_serials(text, timestamptz),
  public.karakcruiser_scan_series(text, timestamptz, timestamptz, text),
  public.karakcruiser_scan_totals(text)
from public, authenticated;
grant execute on function
  public.karakcruiser_adjust_member_points(uuid, integer),
  public.karakcruiser_pass_updated_serials(text, timestamptz),
  public.karakcruiser_scan_series(text, timestamptz, timestamptz, text),
  public.karakcruiser_scan_totals(text)
to anon, service_role;
