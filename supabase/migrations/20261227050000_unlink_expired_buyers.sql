-- ADR-0092 decision 2 and its amendment 1: when a buyer's contact expires, the sale also loses its link to the person. Until now the
-- purge deleted sale_contacts and left orders.email_hash, and a hash of an email address can be matched by anyone who knows the address.
-- The same goes for the click id in orders.attribution_id (<source>:<click id>): the source stays, for the totals.
-- The sale itself stays: product, amounts, time, creator split.
--
-- Same signature and same result (the number of contacts deleted), so the daily job works before and after this migration.
-- The holds are those of 20261223210000, applied to the whole sale:
--   a purchase by the same buyer, or a refund or reversal of this sale, inside the window;
--   an audit_log row of a refund or refused webhook of this sale inside the window;
--   a contact of this sale that is still kept.
-- No lock on orders. A purchase landing mid-purge can only cost an already expired link of an older sale. A refund landing mid-purge
-- brings its own copy of the hash; it is inside the window, so that sale is held and cleared once the refund has expired.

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

  -- After the contacts, so that a contact deleted just now no longer holds its sale. Every row of the sale is cleared: a refund and a
  -- reversal carry a copy of the hash. same_sale includes the row itself, so a row inside the window is never cleared.
  update public.orders o
  set email_hash = null,
      attribution_id = nullif(split_part(o.attribution_id, ':', 1), '')
  where (o.email_hash is not null or o.attribution_id like '%:%')
    and not exists (
      select 1
      from public.orders recent
      where recent.email_hash = o.email_hash
        and recent.event_type = 'sale'
        and recent.occurred_at >= v_cutoff
    )
    and not exists (
      select 1
      from public.orders same_sale
      where same_sale.provider = o.provider
        and same_sale.sale_id = o.sale_id
        and same_sale.occurred_at >= v_cutoff
    )
    and not exists (
      select 1
      from public.sale_contacts sc
      where sc.provider = o.provider
        and sc.sale_id = o.sale_id
    )
    and not exists (
      select 1
      from public.audit_log al
      where al.event in ('SALE_REFUNDED', 'SALE_REFUND_PART', 'MANUAL_REVIEW_REQUIRED_REFUND', 'WEBHOOK_TERMINAL_REJECT', 'WEBHOOK_PROVIDER_SWITCHED_OFF')
        and al.at >= v_cutoff
        and al.details ->> 'provider' = o.provider
        and al.details ->> 'sale_id' = o.sale_id
    );

  return v_deleted;
end;
$$;

revoke all on function public.purge_expired_sale_contacts(integer, timestamptz) from public, anon, authenticated;
grant execute on function public.purge_expired_sale_contacts(integer, timestamptz) to service_role;

comment on column public.orders.email_hash is
  'SHA-256 of the buyer''s email, to find the sales of one buyer. Null when not known, and after the retention period (purge_expired_sale_contacts).';

notify pgrst, 'reload schema';
