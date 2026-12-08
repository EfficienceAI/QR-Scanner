-- A small key/value table for La Bottega Milanese: settings that are changed
-- while the site is running, not at deploy time. Its first key is
-- `signup_url`, where the printed sign-up QR code leads (lib/signup-link.js).
-- Without this table the code still works: /qr falls back to the site's own
-- sign-up page, and only changing where it leads is refused.
--
-- For La Bottega's project only (012 is Orto's, 013 is Bistro 804's, each for
-- its own database). Service role only, like `members`: RLS on, no policies,
-- anon revoked.

create table if not exists public.settings (
  key         text primary key check (char_length(key) between 1 and 64),
  value       text check (value is null or char_length(value) <= 2000),
  updated_at  timestamptz not null default now()
);

alter table public.settings enable row level security;
revoke all on public.settings from anon, authenticated;
