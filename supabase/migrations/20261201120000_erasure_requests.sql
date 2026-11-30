-- Buyer erasure requests (retention and erasure, payments/src/retention.ts). A request is created from the buyer's email
-- hash; only the SHA-256 of the confirmation token is stored, so the table never holds a usable token. Service role only
-- (RLS on, no policies, no grants), the same pattern as public.sale_contacts.

create table if not exists public.erasure_requests (
  id           uuid        primary key default gen_random_uuid(),
  email_hash   text        not null check (email_hash ~ '^[0-9a-f]{64}$'),
  token_hash   text        not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  status       text        not null default 'pending' check (status in ('pending', 'completed', 'expired')),
  requested_at timestamptz not null default now(),
  expires_at   timestamptz not null,
  confirmed_at timestamptz,
  completed_at timestamptz,
  result       jsonb
);

comment on table public.erasure_requests is
  'Buyer erasure requests. Holds the email hash (pseudonymous personal data) and the SHA-256 of the confirmation token. Service role only.';

alter table public.erasure_requests enable row level security;
revoke all on table public.erasure_requests from public, anon, authenticated;
