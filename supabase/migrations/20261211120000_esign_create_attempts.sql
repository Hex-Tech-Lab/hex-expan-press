-- B2B e-sign create attempts (at-most-once legal write, T7).
--
-- Firma has no idempotency key on create or create-and-send, and no external-reference field on the request. Each create
-- is recorded here before the provider call (status 'pending') and resolved after it:
--   created       the provider id is stored in provider_request_id
--   not_created   the provider definitely did not create the request (a retry is allowed)
--   unresolved    the outcome could not be confirmed (no create may be retried for this attempt; reconcile first)
-- attempt_id is also the marker placed in the signing-request name (Firma list endpoint, partial name match).
--
-- Times: created_at and updated_at are UTC with millisecond precision (timestamptz(3)).
--
-- STATUS: WRITTEN, NOT APPLIED. Apply to test first, then production (migration parity rule). Do not apply from this branch.
--
-- ROLLBACK (drops the table and its rows; run only if the code that writes it is also reverted):
--   drop table if exists public.esign_create_attempts;

create table if not exists public.esign_create_attempts (
  attempt_id          uuid primary key,
  creator_id          uuid not null references auth.users (id) on delete restrict,
  -- The product the create is for. The single-active-attempt guard (created or unresolved blocks a new create) reads by this column.
  product_id          uuid not null references public.products (id) on delete restrict,
  status              text not null check (status in ('pending', 'created', 'not_created', 'unresolved', 'reset')),
  provider_request_id text,
  reason              text,
  -- Manual reset by an operator (admin only). Who and when are recorded; the reset attempt no longer blocks a new create.
  reset_by            uuid references auth.users (id) on delete restrict,
  reset_at            timestamptz(3),
  created_at          timestamptz(3) not null,
  updated_at          timestamptz(3) not null default now(),
  constraint esign_create_attempts_created_has_request
    check (status <> 'created' or provider_request_id is not null),
  constraint esign_create_attempts_reset_recorded
    check (status <> 'reset' or (reset_by is not null and reset_at is not null))
);

-- Single-active-attempt guard (H2): one lookup per product for created or unresolved rows.
create index if not exists esign_create_attempts_product_active_idx
  on public.esign_create_attempts (product_id, status);

-- A sweeper for rows left 'pending' (a process stopped between begin and the outcome) is a planned item (ADR 0074 housekeeping, post-KYC).
-- It is not built in this migration or yet in the code. The index below is for that sweeper, which reads by status and age.
create index if not exists esign_create_attempts_status_created_idx
  on public.esign_create_attempts (status, created_at);

-- Service role only. RLS is on with no client policy, and the restrictive deny matches the other B2B tables.
alter table public.esign_create_attempts enable row level security;
revoke all on public.esign_create_attempts from anon, authenticated;
-- create policy has no if-not-exists form, so drop first to keep the migration re-runnable (repo convention).
drop policy if exists deny_client_esign_create_attempts on public.esign_create_attempts;
create policy deny_client_esign_create_attempts on public.esign_create_attempts
  as restrictive for all to anon, authenticated using (false) with check (false);
