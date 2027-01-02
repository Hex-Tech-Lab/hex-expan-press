-- Unsubscribe (ADR 0124). The checkout box promises "You can unsubscribe at any time"; until now only a person could do it.
--
--   1. marketing_optouts keeps who unsubscribed, as the same one-way hash the orders hold, never the address. It stays after the buyer's
--      address is deleted, so that a later list cannot bring the person back.
--   2. record_marketing_optout stores it. A hash we hold nothing about is not stored, so a made-up link cannot fill the table.
--   3. marketing_recipients is the ONLY source of addresses for news and offers: who ticked the box with an order, and has not
--      unsubscribed since. A later order with the box ticked counts again. An order without the tick takes nothing back.
-- No stored row is read or changed. Safe to apply twice. Apply it before the code.

create table if not exists public.marketing_optouts (
  email_hash text        primary key constraint marketing_optouts_hash_hex check (email_hash ~ '^[0-9a-f]{64}$'),
  at         timestamptz not null default clock_timestamp()
);

comment on table public.marketing_optouts is
  'Who unsubscribed from news and offers: the hash of the address and the latest time. Service role only. Kept after the address is deleted.';

alter table public.marketing_optouts enable row level security;
-- The server writes through record_marketing_optout and reads through marketing_recipients, so nobody has rights on the table itself.
revoke all on table public.marketing_optouts from public, anon, authenticated, service_role;
drop policy if exists deny_client_marketing_optouts on public.marketing_optouts;
create policy deny_client_marketing_optouts on public.marketing_optouts as restrictive for all to anon, authenticated using (false) with check (false);

create or replace function public.record_marketing_optout(p_email_hash text)
returns void
language plpgsql security definer set search_path = '' as $$
begin
  if p_email_hash is null or p_email_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'record_marketing_optout needs a sha256 in lower-case hex' using errcode = 'invalid_parameter_value';
  end if;
  if exists (select 1 from public.sale_contacts c where c.email_hash = p_email_hash)
     or exists (select 1 from public.orders o where o.email_hash = p_email_hash)
     or exists (select 1 from public.marketing_optouts u where u.email_hash = p_email_hash) then
    insert into public.marketing_optouts (email_hash, at) values (p_email_hash, clock_timestamp())
    on conflict (email_hash) do update set at = excluded.at;
  end if;
end;
$$;
revoke all on function public.record_marketing_optout(text) from public, anon, authenticated;
grant execute on function public.record_marketing_optout(text) to service_role;

create or replace function public.marketing_recipients()
returns table (buyer_email text, email_hash text)
language sql stable security definer set search_path = '' as $$
  select distinct c.buyer_email, c.email_hash
  from public.sale_contacts c
  join public.orders o on o.provider = c.provider and o.sale_id = c.sale_id and o.event_type = 'sale'
  where o.buyer_email_consent is true
    and not exists (select 1 from public.marketing_optouts u where u.email_hash = c.email_hash and u.at >= o.occurred_at)
$$;
revoke all on function public.marketing_recipients() from public, anon, authenticated;
grant execute on function public.marketing_recipients() to service_role;

-- contacts are looked up by hash here and by delete_buyer_data.
create index if not exists sale_contacts_email_hash_idx on public.sale_contacts (email_hash);

comment on column public.orders.buyer_email_consent is
  'Buyer-supplied checkbox from the checkout email step. Orders up to and including the day PR 184 (audit H3, written 2026-12-19) was deployed: one box, ticked by default, covering e-book delivery by email and updates, so true is not an updates opt-in. Later orders: opt-in to updates only, unticked by default; delivery by email is part of the purchase and needs no consent. From the day PR 317 (written 2027-01-02) was deployed the box also names similar books and material; an earlier true covers updates about the purchase only. NULL = no value reached the order (including an unticked box on a rail that cannot carry it); never an opt-in. Addresses for news and offers come from marketing_recipients() only.';

notify pgrst, 'reload schema';
