-- Migration: 20261211120000_buyer_consent_receipts.sql
-- Description: B2C buyer consent receipts (GDPR Article 7(1): the controller must be able to demonstrate consent). One row
-- per consent given at checkout, written server-side BEFORE the buyer is redirected to a payment provider.
--   * buyer_notice_acceptance: required. The buyer accepts the purchase notice (terms, and that the download link is sent
--     to their email for this purchase). It gates checkout. It is NOT marketing.
--   * marketing_optin: optional, default unchecked. Written only when the buyer ticks it. The download email never
--     depends on it.
-- Append-only (private.forbid_mutation). Service role only: no client read or write policy.
-- Rollback: drop table public.buyer_consent_receipts;
-- NOT APPLIED. Parity rule: apply to test first, then production only after the founder approves.

create table if not exists public.buyer_consent_receipts (
  id                    uuid primary key default gen_random_uuid(),
  -- The checkout attempt this consent belongs to (one id per server-side checkout, created before the redirect).
  sale_intent_id        uuid not null,
  product_id            uuid not null references public.products(id) on delete restrict,
  -- The payment rail the buyer was sent to (product_rails.provider, for example 'whop' or 'paddle').
  provider              text not null check (length(btrim(provider)) > 0),
  consent_kind          text not null check (consent_kind in ('buyer_notice_acceptance', 'marketing_optin')),
  -- Only a given consent is stored. A refusal writes nothing (a marketing opt-out is simply the absence of a marketing row).
  granted               boolean not null check (granted),
  -- Version label of the exact text the buyer saw. Required and non-empty: a receipt without its text is not evidence.
  consent_text_version  text not null check (length(btrim(consent_text_version)) > 0),
  -- The purposes the consent covers, as written in the settings registry. Required and non-empty.
  purposes              text[] not null check (cardinality(purposes) > 0),
  -- The moment of consent, in UTC milliseconds since the Unix epoch. Display converts to Cairo time; never store local time.
  recorded_at_ms        bigint not null check (recorded_at_ms > 0),
  created_at            timestamptz not null default now(),
  unique (sale_intent_id, consent_kind)
);

create index if not exists buyer_consent_receipts_product_idx on public.buyer_consent_receipts (product_id);

comment on table public.buyer_consent_receipts is
  'B2C buyer consent receipts, written server-side before the payment redirect. Append-only. Service role only.';

alter table public.buyer_consent_receipts enable row level security;

create trigger buyer_consent_receipts_append_only before update or delete on public.buyer_consent_receipts
  for each row execute function private.forbid_mutation();

-- Service role only: no buyer, creator or anonymous role reads or writes this table directly.
revoke all on public.buyer_consent_receipts from anon, authenticated;

create policy "service_role full access on buyer_consent_receipts"
  on public.buyer_consent_receipts
  for all
  using (auth.role() = 'service_role' or current_user = 'service_role')
  with check (auth.role() = 'service_role' or current_user = 'service_role');
