-- A card taken out of PassKit (api/admin/passkit-retire.js). The customer and
-- their points stay here; the card may still be in their Wallet showing the
-- same QR, and the scanner serves it from this table once this is set.
-- 008 and 009 are the two cafes on branch feat/orto-cafe; this is numbered
-- past them so the two do not collide when that branch is merged.
alter table public.members add column if not exists passkit_retired_at timestamptz;
