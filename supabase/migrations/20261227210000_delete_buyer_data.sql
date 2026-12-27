-- A buyer asks for their data to be deleted (ADR 0092 decision 2). scripts/ops/delete_buyer_data.ts calls delete_buyer_data by hand.
-- Order: first the code that knows the code XBD01 (payments/src/ledger.ts) is deployed, then this migration. The other way round, a
-- repeated event of a deleted sale would be answered 503 Service Unavailable until the deploy.
-- Needs 20261227120000 (sale_artifacts, close_buyer_copies) and 20261227160000 (the purge replaced below).

-- The lookups below ask by sale. Nothing else in audit_log is indexed that way for these events.
create index if not exists audit_log_buyer_hold_idx
  on public.audit_log ((details ->> 'provider'), (details ->> 'sale_id'))
  where event in ('SALE_REFUNDED', 'SALE_REFUND_PART', 'SALE_DISPUTE_LOST', 'MANUAL_REVIEW_REQUIRED_REFUND', 'WEBHOOK_TERMINAL_REJECT', 'WEBHOOK_PROVIDER_SWITCHED_OFF');

-- Both the purge and a request look up every sale of one address.
create index if not exists orders_email_hash_idx on public.orders (email_hash) where email_hash is not null;
create index if not exists sale_contacts_email_hash_idx on public.sale_contacts (email_hash);

-- When money of this sale last went back or was in question, or null. The one hold rule, for the daily purge and for a buyer's request.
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
      where al.event in ('SALE_REFUNDED', 'SALE_REFUND_PART', 'SALE_DISPUTE_LOST', 'MANUAL_REVIEW_REQUIRED_REFUND', 'WEBHOOK_TERMINAL_REJECT', 'WEBHOOK_PROVIDER_SWITCHED_OFF')
        and al.details ->> 'provider' = p_provider
        and al.details ->> 'sale_id' = p_sale_id
    )
  );
$$;
revoke all on function public.buyer_hold_since(text, text) from public, anon, authenticated;
grant execute on function public.buyer_hold_since(text, text) to service_role;

-- True when this buyer bought something since that time. A sale can be booked before its address arrives: then only its contact has the hash.
-- The daily purge keeps an older contact for such a buyer, and delete_buyer_data promises a date that counts on it.
create or replace function public.buyer_bought_since(p_email_hash text, p_since timestamptz)
returns boolean
language sql
stable
set search_path = ''
as $$
  select exists (
    select 1
    from public.orders o
    where o.email_hash = p_email_hash
      and o.event_type = 'sale'
      and o.occurred_at >= p_since
  ) or exists (
    select 1
    from public.sale_contacts sc
    join public.orders o on o.provider = sc.provider and o.sale_id = sc.sale_id
    where sc.email_hash = p_email_hash
      and o.event_type = 'sale'
      and o.occurred_at >= p_since
  );
$$;
revoke all on function public.buyer_bought_since(text, timestamptz) from public, anon, authenticated;
grant execute on function public.buyer_bought_since(text, timestamptz) to service_role;

-- The same purge as in 20261227160000, with the hold rule taken from buyer_hold_since and the newer purchase from buyer_bought_since.
-- No lock on orders. A purchase landing mid-purge can only cost already expired links of older sales. A refund landing mid-purge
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
    and not public.buyer_bought_since(sc.email_hash, v_cutoff)
    and coalesce(public.buyer_hold_since(sc.provider, sc.sale_id) < v_cutoff, true);
  get diagnostics v_deleted = row_count;

  -- After the contacts, so that a contact deleted just now no longer holds its sale. Every row of the sale is cleared: a refund and a
  -- reversal carry a copy of the hash. same_sale includes the row itself, so a row inside the window is never cleared.
  update public.orders o
  set email_hash = null,
      attribution_id = nullif(split_part(o.attribution_id, ':', 1), '')
  where (o.email_hash is not null or o.attribution_id like '%:%')
    and not public.buyer_bought_since(o.email_hash, v_cutoff)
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
    and coalesce(public.buyer_hold_since(o.provider, o.sale_id) < v_cutoff, true);

  return v_deleted;
end;
$$;
revoke all on function public.purge_expired_sale_contacts(integer, timestamptz) from public, anon, authenticated;
grant execute on function public.purge_expired_sale_contacts(integer, timestamptz) to service_role;

-- True when this sale's buyer data was deleted on request. Waits for a deletion of the same sale that is still running, so that a
-- webhook at the same moment cannot store the address just after it was deleted.
create or replace function public.buyer_data_deleted(p_provider text, p_sale_id text)
returns boolean
language plpgsql
set search_path = ''
as $$
begin
  -- With an older snapshot the lock would be waited for, and the deletion it waited for not seen.
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'buyer_data_deleted needs READ COMMITTED (got %)', current_setting('transaction_isolation');
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('buyer_data:' || p_provider || ':' || p_sale_id, 0));
  return exists (select 1 from public.audit_log al where al.idempotency_key = 'BUYER_DATA_DELETED:' || p_provider || ':' || p_sale_id);
end;
$$;
revoke all on function public.buyer_data_deleted(text, text) from public, anon, authenticated;
grant execute on function public.buyer_data_deleted(text, text) to service_role;

-- A provider can repeat a sale event at any time. The ledger knows this code and answers the event as done (payments/src/ledger.ts).
create or replace function public.sale_contacts_refuse_deleted()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if public.buyer_data_deleted(new.provider, new.sale_id) then
    raise exception 'sale_contacts: the buyer data of this sale was deleted on request' using errcode = 'XBD01';
  end if;
  return new;
end;
$$;
revoke all on function public.sale_contacts_refuse_deleted() from public, anon, authenticated;
drop trigger if exists sale_contacts_refuse_deleted on public.sale_contacts;
create trigger sale_contacts_refuse_deleted before insert or update on public.sale_contacts
  for each row execute function public.sale_contacts_refuse_deleted();

-- A refund that is booked later copies the coded address and the click id of its sale. The money row is saved without them, never refused.
create or replace function public.orders_unlink_deleted()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  -- The first row of a sale: there was nothing to delete yet.
  if tg_op = 'INSERT' and new.event_type = 'sale' then
    return new;
  end if;
  if public.buyer_data_deleted(new.provider, new.sale_id) then
    new.email_hash := null;
    new.attribution_id := nullif(split_part(new.attribution_id, ':', 1), '');
  end if;
  return new;
end;
$$;
revoke all on function public.orders_unlink_deleted() from public, anon, authenticated;
drop trigger if exists orders_unlink_deleted on public.orders;
create trigger orders_unlink_deleted before insert or update of email_hash, attribution_id on public.orders
  for each row when (new.email_hash is not null or new.attribution_id like '%:%')
  execute function public.orders_unlink_deleted();

-- Every sale of the buyer who made the named sale, and what a deletion does with each:
--   free     nothing holds it. Deleted when it is confirmed.
--   held     money went back or was in question inside the contact time. Kept until held_until, when
--            the daily purge deletes it, unless the buyer buys again before.
--   owed     paid, but the link was never sent. The address is the only way to deliver the book, so it stays.
--   shared   another provider sold under the same sale id, and download_events names no provider: ending the links could end the other's.
-- p_confirmed: null only looks. Otherwise the free sales that a person has seen and confirmed, [{"provider", "sale_id"}, ...]. When the free
-- sales are no longer exactly those, it raises XBD02 and nothing is changed, because a deletion cannot be undone.
-- status: found, no_sale, other_address, already_deleted, or no_address (none is stored any more, so there is nothing to compare or delete). Only the hash of the address comes in, so no address is ever logged here.
create or replace function public.delete_buyer_data(
  p_provider       text,
  p_sale_id        text,
  p_email_hash     text,
  p_retention_days integer,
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
     or p_retention_days is null or p_retention_days <= 0
     or p_by is null or length(btrim(p_by)) = 0 then
    raise exception 'delete_buyer_data: a value is missing or wrong';
  end if;
  v_cutoff := p_now - (interval '86400 seconds' * p_retention_days);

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
      -- The purge waits for the hold and for the day the contact was saved, which can be later than both sale and refund.
      'held_until', case when v_state = 'held' then greatest(
        v_since,
        (select sc.captured_at from public.sale_contacts sc where sc.provider = v_sale.provider and sc.sale_id = v_sale.sale_id)
      ) + (interval '86400 seconds' * p_retention_days) end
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
    update public.delivery_sends ds set link_ciphertext = null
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

  -- The purge keeps every contact of an address that bought something inside the contact time. A kept sale that is newer than the hold
  -- therefore moves the date. The free sales do not count: their coded address goes with this deletion.
  select v_sales_dated.sales into v_sales
  from (
    select jsonb_agg(
      case when s.sale ->> 'state' = 'held' then
        s.sale || jsonb_build_object('held_until', greatest(
          (s.sale ->> 'held_until')::timestamptz,
          (select max((k.sale ->> 'sold_at')::timestamptz) from jsonb_array_elements(v_sales) k(sale) where k.sale ->> 'state' <> 'free') + interval '86400 seconds' * p_retention_days
        ))
      else s.sale end
      order by s.n
    ) as sales
    from jsonb_array_elements(v_sales) with ordinality s(sale, n)
  ) v_sales_dated;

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
