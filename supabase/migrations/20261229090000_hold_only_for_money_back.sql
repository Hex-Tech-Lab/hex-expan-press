-- Two corrections to 20261227210000, found in the review of 29 December 2026. Needs that migration. Safe to repeat.
--
-- 1. A refused notice held the buyer's address also when it was about something else, for example a repeated sale notice. The privacy page
--    names only a refund or a dispute. The webhook writes refund_id only for a notice about a refund, a dispute or a complaint
--    (auditContext in web/app/api/billing/webhook/handler.ts), so that is asked for. Everything that uses buyer_hold_since follows.
-- 2. A deletion on request also closes the claim of the delivery. Nothing else in delete_buyer_data differs.

create or replace function public.buyer_hold_since(p_provider text, p_sale_id text)
returns timestamptz
language sql
stable
set search_path = ''
as $$
  select greatest(
    (
      select max(adj.occurred_at)
      from public.orders adj
      where adj.provider = p_provider
        and adj.sale_id = p_sale_id
        and adj.event_type in ('refund', 'refund_reversal')
    ),
    (
      select max(al.at)
      from public.audit_log al
      where (
          al.event in ('SALE_REFUNDED', 'SALE_REFUND_PART', 'SALE_DISPUTE_LOST', 'MANUAL_REVIEW_REQUIRED_REFUND')
          or (al.event in ('WEBHOOK_TERMINAL_REJECT', 'WEBHOOK_PROVIDER_SWITCHED_OFF') and al.details ? 'refund_id')
        )
        and al.details ->> 'provider' = p_provider
        and al.details ->> 'sale_id' = p_sale_id
    )
  );
$$;
revoke all on function public.buyer_hold_since(text, text) from public, anon, authenticated;
grant execute on function public.buyer_hold_since(text, text) to service_role;

create or replace function public.delete_buyer_data(
  p_provider       text,
  p_sale_id        text,
  p_email_hash     text,
  p_hold_days      integer,
  p_by             text,
  p_confirmed      jsonb,
  p_now            timestamptz default now()
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_cutoff timestamptz;
  v_sale   record;
  v_since  timestamptz;
  v_state  text;
  v_sales  jsonb := '[]'::jsonb;
begin
  if p_provider is null or p_sale_id is null or p_now is null
     or p_email_hash is null or p_email_hash !~ '^[0-9a-f]{64}$'
     or p_hold_days is null or p_hold_days <= 0
     or p_by is null or length(btrim(p_by)) = 0 then
    raise exception 'delete_buyer_data: a value is missing or wrong';
  end if;
  v_cutoff := p_now - (interval '86400 seconds' * p_hold_days);

  if not exists (select 1 from public.orders o where o.provider = p_provider and o.sale_id = p_sale_id and o.event_type = 'sale') then
    return jsonb_build_object('status', 'no_sale');
  end if;
  -- Without the lock: locks are taken only in the loop below, in its order.
  if exists (select 1 from public.audit_log al where al.idempotency_key = 'BUYER_DATA_DELETED:' || p_provider || ':' || p_sale_id) then
    return jsonb_build_object('status', 'already_deleted');
  end if;
  if not exists (select 1 from public.orders o where o.provider = p_provider and o.sale_id = p_sale_id and o.email_hash is not null)
     and not exists (select 1 from public.sale_contacts sc where sc.provider = p_provider and sc.sale_id = p_sale_id) then
    return jsonb_build_object('status', 'no_address');
  end if;
  if not exists (select 1 from public.orders o where o.provider = p_provider and o.sale_id = p_sale_id and o.email_hash = p_email_hash)
     and not exists (select 1 from public.sale_contacts sc where sc.provider = p_provider and sc.sale_id = p_sale_id and sc.email_hash = p_email_hash) then
    return jsonb_build_object('status', 'other_address');
  end if;

  -- In one fixed order, so that two runs at once take the locks one after the other. A webhook that locks a row of orders first can still
  -- meet this in a deadlock. Postgres ends one of the two, and the provider or the person repeats it.
  for v_sale in
    select o.provider, o.sale_id, o.occurred_at
    from public.orders o
    where o.event_type = 'sale'
      and (
        o.email_hash = p_email_hash
        or exists (select 1 from public.sale_contacts sc where sc.provider = o.provider and sc.sale_id = o.sale_id and sc.email_hash = p_email_hash)
      )
    order by o.provider, o.sale_id
  loop
    -- Takes the lock of the sale. True when another run deleted it since the list was read.
    continue when public.buyer_data_deleted(v_sale.provider, v_sale.sale_id);
    v_since := public.buyer_hold_since(v_sale.provider, v_sale.sale_id);
    v_state := case
      when v_since >= v_cutoff then 'held'
      when not exists (
        select 1 from public.audit_log al
        where al.event = 'DELIVERY_LINK_SENT'
          and al.details ->> 'sale_id' = v_sale.sale_id
          and al.details ->> 'provider' = v_sale.provider
      ) and not exists (
        select 1 from public.audit_log al where al.idempotency_key = 'SALE_REFUNDED:' || v_sale.provider || ':' || v_sale.sale_id
      ) then 'owed'
      when exists (select 1 from public.orders other where other.sale_id = v_sale.sale_id and other.provider <> v_sale.provider) then 'shared'
      else 'free'
    end;
    v_sales := v_sales || jsonb_build_object(
      'provider', v_sale.provider,
      'sale_id', v_sale.sale_id,
      'sold_at', v_sale.occurred_at,
      'state', v_state,
      'marked', exists (select 1 from public.sale_artifacts sa where sa.provider = v_sale.provider and sa.sale_id = v_sale.sale_id and sa.code is not null),
      'held_until', case when v_state = 'held' then v_since + (interval '86400 seconds' * p_hold_days) end
    );
    continue when v_state <> 'free' or p_confirmed is null;

    -- First, so that the two triggers above already refuse this sale.
    insert into public.audit_log (event, details, idempotency_key)
    values (
      'BUYER_DATA_DELETED',
      jsonb_build_object('provider', v_sale.provider, 'sale_id', v_sale.sale_id, 'by', btrim(p_by)),
      'BUYER_DATA_DELETED:' || v_sale.provider || ':' || v_sale.sale_id
    );
    delete from public.sale_contacts sc where sc.provider = v_sale.provider and sc.sale_id = v_sale.sale_id;
    update public.orders o
    set email_hash = null, attribution_id = nullif(split_part(o.attribution_id, ':', 1), '')
    where o.provider = v_sale.provider and o.sale_id = v_sale.sale_id;
    -- Closed as well, as the daily purge does: an open claim without a message counts as a sale that still waits for its email.
    update public.delivery_sends ds set link_ciphertext = null, state = 'sent'
    where ds.provider = v_sale.provider and ds.sale_id = v_sale.sale_id and ds.link_ciphertext is not null;
    update public.download_events de set expires_at = p_now
    where de.sale_id = v_sale.sale_id and de.event_type = 'link_issued' and de.expires_at > p_now;
    -- The daily clean-up deletes the file of a closed row.
    update public.sale_artifacts sa set status = 'purged', purged_at = p_now
    where sa.provider = v_sale.provider and sa.sale_id = v_sale.sale_id and sa.status <> 'purged';
  end loop;

  -- Raising undoes whatever the loop has deleted.
  if p_confirmed is not null and (
    select coalesce(jsonb_agg(f.pair order by f.pair), '[]'::jsonb)
    from (select jsonb_build_object('provider', s ->> 'provider', 'sale_id', s ->> 'sale_id') as pair from jsonb_array_elements(v_sales) s where s ->> 'state' = 'free') f
  ) is distinct from (
    select coalesce(jsonb_agg(c.pair order by c.pair), '[]'::jsonb) from jsonb_array_elements(p_confirmed) c(pair)
  ) then
    raise exception 'delete_buyer_data: the sales that can be deleted are not the confirmed ones any more' using errcode = 'XBD02';
  end if;

  -- Another run deleted every sale since the list was read.
  if v_sales = '[]'::jsonb then
    return jsonb_build_object('status', 'already_deleted');
  end if;

  return jsonb_build_object(
    'status', 'found',
    'sales', v_sales,
    -- A sign-up is not a sale and is not touched here. The latest answer of this address counts.
    'marketing_opt_in', coalesce((
      select mc.decision = 'opt_in'
      from public.marketing_consents mc
      where encode(sha256(convert_to(lower(btrim(mc.email)), 'UTF8')), 'hex') = p_email_hash
      order by mc.at desc, mc.id
      limit 1
    ), false)
  );
end;
$$;
revoke all on function public.delete_buyer_data(text, text, text, integer, text, jsonb, timestamptz) from public, anon, authenticated;
grant execute on function public.delete_buyer_data(text, text, text, integer, text, jsonb, timestamptz) to service_role;

notify pgrst, 'reload schema';
