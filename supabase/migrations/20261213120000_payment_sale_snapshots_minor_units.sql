-- Migration: 20261213120000_payment_sale_snapshots_minor_units.sql
-- Description: money amounts are stored exactly as charged, never rounded, and never negative (decision 13 Dec 2026, cubic P2
-- findings on PR 170).
--   1. Presentment amounts widen from numeric(14,2) to numeric(15,3), so a three-decimal currency (KWD, BHD, OMR, JOD) is stored
--      without rounding. The integer part stays at 12 digits. The application refuses any amount with more decimals than its
--      currency's minor unit before the write (payments/src/sale_snapshot.ts), so Postgres never rounds one silently.
--   2. usd_total and the presentment amounts must not be negative. A refund or credit has its own path; it is never a negative sale.
-- Widening keeps every stored value. The checks hold for every row the application has written, which refuses negatives already.
-- Rollback: alter table public.payment_sale_snapshots
--   drop constraint if exists payment_sale_snapshots_usd_total_nonneg,
--   drop constraint if exists payment_sale_snapshots_presentment_nonneg,
--   alter column presentment_subtotal type numeric(14,2),
--   alter column presentment_tax type numeric(14,2),
--   alter column presentment_total type numeric(14,2);
--   (Rounds any three-decimal amount; check for such rows first.)

alter table public.payment_sale_snapshots
  alter column presentment_subtotal type numeric(15,3),
  alter column presentment_tax type numeric(15,3),
  alter column presentment_total type numeric(15,3);

alter table public.payment_sale_snapshots
  drop constraint if exists payment_sale_snapshots_usd_total_nonneg,
  add constraint payment_sale_snapshots_usd_total_nonneg check (usd_total is null or usd_total >= 0);

alter table public.payment_sale_snapshots
  drop constraint if exists payment_sale_snapshots_presentment_nonneg,
  add constraint payment_sale_snapshots_presentment_nonneg check (
    (presentment_subtotal is null or presentment_subtotal >= 0)
    and (presentment_tax is null or presentment_tax >= 0)
    and (presentment_total is null or presentment_total >= 0)
  );

-- Column documentation (cubic on PR #171). total_usd is the gross the adapter computed from subtotal and tax; usd_total is the
-- provider's own USD total field, copied as sent. They come from different sources, so both are kept.
comment on column public.payment_sale_snapshots.usd_total is
  'The provider''s own USD total field, copied as sent (Whop usd_total); null when the provider sent none. total_usd is the gross the adapter computed.';
comment on column public.payment_sale_snapshots.presentment_currency is
  'The buyer''s currency, any ISO 4217 code. USD when the buyer paid in USD; null when the provider sent no buyer currency.';

-- PostgREST serves this table: reload its schema cache now.
notify pgrst, 'reload schema';
