-- Recovered 06 Dec 2026: this migration was applied to the test project (wmagphohfsbjolssqctf) without a repo file.
-- SQL copied from supabase_migrations.schema_migrations.statements on test. Production (hex-expan-press) does not have it yet.

create table if not exists public.sale_contacts (
  provider     text        not null,
  sale_id      text        not null check (length(sale_id) between 1 and 128),
  buyer_email  text        not null check (buyer_email = lower(btrim(buyer_email)) and position('@' in buyer_email) > 1),
  email_hash   text        not null check (length(email_hash) = 64),
  captured_at  timestamptz not null default now(),
  primary key (provider, sale_id)
);

comment on table public.sale_contacts is
  'Buyer email per sale (personal data). Service role only. Joined to orders by (provider, sale_id); the email_hash must match orders.email_hash.';

alter table public.sale_contacts enable row level security;
revoke all on table public.sale_contacts from public, anon, authenticated;
