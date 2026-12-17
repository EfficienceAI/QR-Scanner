-- A small key/value table for Karak Cruiser: settings that are changed while the
-- site is running, not at deploy time. Its first key is `signup_url`, where
-- the printed sign-up QR code leads (lib/signup-link.js). Without this table
-- the code still works: /qr falls back to the site's own sign-up page, and
-- only changing where it leads is refused.
--
-- For Karak Cruiser's own database only. 011 is La Bottega's, 012 Orto's and 013 Bistro 804's, each for its own.
-- Same access as the cafe's other tables: the site's public key plus its own
-- x-tenant-key, checked by karakcruiser_access_ok() (see the cafe's first migration).

create table if not exists public.karakcruiser_settings (
  key         text primary key check (char_length(key) between 1 and 64),
  value       text check (value is null or char_length(value) <= 2000),
  updated_at  timestamptz not null default now()
);

alter table public.karakcruiser_settings enable row level security;
revoke all on public.karakcruiser_settings from anon, authenticated;
grant select, insert, update, delete on public.karakcruiser_settings to anon;

drop policy if exists karakcruiser_tenant on public.karakcruiser_settings;
create policy karakcruiser_tenant on public.karakcruiser_settings for all to anon
  using ((select public.karakcruiser_access_ok())) with check ((select public.karakcruiser_access_ok()));
