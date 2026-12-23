-- ADR-0067 (option A, Part 1): buyer email stored beside each sale's email_hash on orders.
-- Service role only (RLS on, no policies, all grants revoked from public, anon, authenticated).
-- Holds personal data: retention purge, erasure, privacy copy, and production apply are Part 2.

create table if not exists public.sale_contacts (
  provider     text        not null,
  sale_id      text        not null check (length(sale_id) between 1 and 128),
  buyer_email  text        not null check (buyer_email = lower(btrim(buyer_email)) and position('@' in buyer_email) > 1),
  email_hash   text        not null constraint sale_contacts_email_hash_hex check (email_hash ~ '^[0-9a-f]{64}$'),
  captured_at  timestamptz not null default now(),
  primary key (provider, sale_id)
);

comment on table public.sale_contacts is
  'Buyer email per sale (personal data). Service role only. Joined to orders by (provider, sale_id); email_hash must match orders.email_hash.';

alter table public.sale_contacts enable row level security;
revoke all on table public.sale_contacts from public, anon, authenticated;
