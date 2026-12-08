-- A small key/value table for Bistro 804: settings that are changed while the
-- site is running, not at deploy time. Its first key is `signup_url`, where
-- the printed sign-up QR code leads (lib/signup-link.js). Without this table
-- the code still works: /qr falls back to the site's own sign-up page, and
-- only changing where it leads is refused.
--
-- For the "Bistro 804 Loyalty" project only. 011 is La Bottega's and 012 is Orto's, each for its own database.
-- Same access as the cafe's other tables: the site's public key plus its own
-- x-tenant-key, checked by bistro804_access_ok() (see the cafe's first migration).

create table if not exists public.bistro804_settings (
  key         text primary key check (char_length(key) between 1 and 64),
  value       text check (value is null or char_length(value) <= 2000),
  updated_at  timestamptz not null default now()
);

alter table public.bistro804_settings enable row level security;
revoke all on public.bistro804_settings from anon, authenticated;
grant select, insert, update, delete on public.bistro804_settings to anon;

drop policy if exists bistro804_tenant on public.bistro804_settings;
create policy bistro804_tenant on public.bistro804_settings for all to anon
  using ((select public.bistro804_access_ok())) with check ((select public.bistro804_access_ok()));
