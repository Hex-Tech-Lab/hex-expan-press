-- Migration: 20261203153130_payment_sale_snapshots.sql
-- Description: one row per provider sale with the full historical snapshot of the transaction at the moment of sale:
-- settlement amounts in USD, tax amount and rate, the buyer's own currency figures, the exchange rate with 4 decimal
-- places, the time to the millisecond, and the billing country. Additive: it does not change public.orders.
-- Rollback: drop table public.payment_sale_snapshots;

create table if not exists public.payment_sale_snapshots (
  id                          uuid primary key default gen_random_uuid(),
  provider                    text not null,
  sale_id                     text not null,
  occurred_at                 timestamptz(3) not null,      -- the moment of sale, to the millisecond
  time_precision              text not null check (time_precision in ('milliseconds', 'seconds')),
  settlement_currency         text not null default 'USD' check (settlement_currency = 'USD'),
  subtotal_usd                numeric(12,2) not null check (subtotal_usd >= 0),
  tax_usd                     numeric(12,2) not null default 0 check (tax_usd >= 0),
  total_usd                   numeric(12,2) not null check (total_usd >= 0),
  usd_total                   numeric(12,2),
  tax_rate_pct                numeric(6,2) not null default 0 check (tax_rate_pct >= 0 and tax_rate_pct <= 100),
  tax_behavior               text,
  presentment_currency        text,                          -- the buyer's currency, any ISO 4217 code; USD for a USD buyer, null when not sent
  presentment_subtotal        numeric(14,2),
  presentment_tax             numeric(14,2),
  presentment_total           numeric(14,2),
  fx_rate_presentment_per_usd numeric(14,4) check (fx_rate_presentment_per_usd is null or fx_rate_presentment_per_usd > 0),
  fx_rate_source              text,
  quote_id                    text,                          -- Whop payment quote; holds the exact exchange rate
  billing_country             text check (billing_country is null or billing_country ~ '^[A-Z]{2}$'),
  snapshot                    jsonb not null check (jsonb_typeof(snapshot) = 'object'),
  created_at                  timestamptz not null default now(),
  unique (provider, sale_id)
);

create index if not exists payment_sale_snapshots_occurred_idx on public.payment_sale_snapshots (occurred_at);

alter table public.payment_sale_snapshots enable row level security;

-- Service role only, the same as the orders ledger. No buyer or creator reads this table directly.
create policy "service_role full access on payment_sale_snapshots"
  on public.payment_sale_snapshots
  for all
  using (auth.role() = 'service_role' or current_user = 'service_role')
  with check (auth.role() = 'service_role' or current_user = 'service_role');

-- PostgREST serves this table: reload its schema cache now. Supabase projects also run the pgrst_ddl_watch event trigger
-- (seen on the test project), which does the same; this line keeps the migration correct where it is absent (cubic P1, PR 170).
notify pgrst, 'reload schema';
