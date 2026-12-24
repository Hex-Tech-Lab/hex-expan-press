-- ADR-0067 (option A): buyer email stored beside each sale's email_hash on orders, plus retention purge.
-- Service role only (RLS on with a restrictive deny policy, all grants revoked from public, anon, authenticated).

create table if not exists public.sale_contacts (
  provider     text        not null check (length(btrim(provider)) >= 1),
  sale_id      text        not null check (length(sale_id) >= 1),
  buyer_email  text        not null check (buyer_email = lower(btrim(buyer_email)) and position('@' in buyer_email) > 1),
  email_hash   text        not null constraint sale_contacts_email_hash_hex check (email_hash ~ '^[0-9a-f]{64}$'),
  captured_at  timestamptz not null default now(),
  primary key (provider, sale_id)
);

comment on table public.sale_contacts is
  'Buyer email per sale (personal data). Service role only. Joined to orders by (provider, sale_id); email_hash must match orders.email_hash.';

alter table public.sale_contacts enable row level security;
revoke all on table public.sale_contacts from public, anon, authenticated, service_role;
-- Revoked first, because the project's default privileges give service_role everything. No update: a stored contact is never overwritten.
grant select, insert, delete on table public.sale_contacts to service_role;
-- Restrictive, as on the other server-only tables (20261118090100): a permissive policy added later still opens nothing.
drop policy if exists deny_client_sale_contacts on public.sale_contacts;
create policy deny_client_sale_contacts on public.sale_contacts as restrictive for all to anon, authenticated using (false) with check (false);

-- The daily purge starts from captured_at.
create index if not exists sale_contacts_captured_at_idx on public.sale_contacts (captured_at);

-- Single set-based purge for buyer contacts (does not touch orders.email_hash).
-- Deletes contacts only when the contact and every sale for the same email_hash are older than p_retention_days,
-- and the sale has no refund or refund_reversal (chargebacks use those event types) inside the window.
-- Whop refunds never reach orders. They leave audit_log rows with the provider and the sale id, so those hold the contact too.
-- A webhook refused for another reason leaves the same row and holds it as well: that keeps a contact longer, never shorter.
-- No lock on orders: a purchase landing mid-purge can only cost an already expired contact row of an older sale; the new sale writes its own contact row.
-- A refund landing mid-purge on a sale past the window ends as if it had arrived after the purge: the contact had already expired.
create index if not exists orders_email_hash_occurred_at_sale_idx
  on public.orders (email_hash, occurred_at)
  where event_type = 'sale';

create or replace function public.purge_expired_sale_contacts(
  p_retention_days integer,
  p_now            timestamptz default now()
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_cutoff  timestamptz;
  v_deleted integer;
begin
  if p_retention_days is null or p_retention_days <= 0 then
    raise exception 'purge_expired_sale_contacts requires a positive retention window (got %)', p_retention_days;
  end if;
  if p_now is null then
    raise exception 'purge_expired_sale_contacts requires a non-null reference timestamp';
  end if;

  -- Exact 24-hour days to match JS retentionCutoffIso regardless of session time zone.
  v_cutoff := p_now - (interval '86400 seconds' * p_retention_days);

  delete from public.sale_contacts sc
  where sc.captured_at < v_cutoff
    and not exists (
      select 1
      from public.orders o
      where o.email_hash = sc.email_hash
        and o.event_type = 'sale'
        and o.occurred_at >= v_cutoff
    )
    and not exists (
      select 1
      from public.orders adj
      where adj.provider = sc.provider
        and adj.sale_id = sc.sale_id
        and adj.event_type in ('refund', 'refund_reversal')
        and adj.occurred_at >= v_cutoff
    )
    and not exists (
      select 1
      from public.audit_log al
      where al.event in ('SALE_REFUNDED', 'SALE_REFUND_PART', 'MANUAL_REVIEW_REQUIRED_REFUND', 'WEBHOOK_TERMINAL_REJECT', 'WEBHOOK_PROVIDER_SWITCHED_OFF')
        and al.at >= v_cutoff
        and al.details ->> 'provider' = sc.provider
        and al.details ->> 'sale_id' = sc.sale_id
    );

  get diagnostics v_deleted = row_count;
  return v_deleted;
end;
$$;

revoke all on function public.purge_expired_sale_contacts(integer, timestamptz) from public, anon, authenticated;
grant execute on function public.purge_expired_sale_contacts(integer, timestamptz) to service_role;

notify pgrst, 'reload schema';
