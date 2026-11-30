-- ADR-0067 (accepted option A, decision 2026-11-28): the buyer's email is saved against each sale,
-- beside the sale's email_hash on orders. Service role only (RLS on, no policies, no grants), the
-- same pattern as public.delivery_sends. Holds personal data: retention and the privacy copy must
-- be settled before this runs in production.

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
