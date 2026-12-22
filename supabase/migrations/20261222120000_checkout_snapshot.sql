-- Checkout snapshot (ADR-0079, option 1). One SECURITY DEFINER read for the checkout route, so the
-- publishable key can run checkout without the service-role key and without opening products,
-- consents, house_release_pins or product_rails to anon.
--
-- Mirrors, in order, what web/app/api/billing/checkout/route.ts does through the admin client:
--   1. product resolution (lookupProduct): id, handle/slug, or bare slug (ambiguous / needs handle / not found);
--   2. the gate, in the same reason order: launched (checkout_mode live or sandbox), priced, then checkHousePin for house
--      products, or owner, consents C1/C2/C3 active, release hash and C2 approval hash (checkCreatorConsents);
--   3. the active product_rails rows, ordered by weight, for the route's resolveCheckoutRails (it skips inactive rows).
-- Anon can call this directly, so a refused product returns no rails and a null paddle_price_id: either one is enough to
-- open a checkout at the provider without passing the gate.
-- The route's own switches (S2, S3, sandbox origin) are not in the database, so the route must still apply them.
-- The reason codes map to the route's refusals. Consent rows, document hashes and release hashes are never returned.
-- Shares the chain rules of consent-chain.ts through strict_active_consent_kinds (20261116142329).
--
-- Not applied anywhere yet. Review, then apply to hex-expan-test first (ADR-0079 rollout step 2).

create or replace function public.checkout_snapshot(p_product text)
returns jsonb
language plpgsql
stable -- one snapshot for every read: a consent committed mid-call cannot mix with older rows
security definer
set search_path = ''
as $$
declare
  v_ref text := coalesce(p_product, '');
  v_count int;
  v_p public.products%rowtype;
  v_handle text;
  v_is_house boolean;
  v_kind text;
  v_reason text := null;
  v_active text[];
  v_release text;
  v_pin text;
  v_approved text;
  v_c2_heads int;
  v_rails jsonb;
begin
  -- 1. resolution, as lookupProduct does it
  if v_ref ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    select p.* into v_p from public.products p where p.id = v_ref::uuid;
  elsif position('/' in v_ref) > 0 then
    select p.* into v_p
    from public.products p
    join public.creators c on c.id = p.creator_id
    where p.slug = split_part(v_ref, '/', 2)
      and c.handle = split_part(v_ref, '/', 1)
    limit 1;
  else
    select count(*) into v_count from public.products where slug = v_ref;
    if v_count > 1 then
      return jsonb_build_object('status', 'ambiguous');
    elsif v_count = 1 then
      return jsonb_build_object('status', 'needs_handle');
    end if;
    return jsonb_build_object('status', 'not_found');
  end if;
  if v_p.id is null then
    return jsonb_build_object('status', 'not_found');
  end if;

  select c.handle, c.is_house into v_handle, v_is_house
  from public.creators c where c.id = v_p.creator_id;
  v_is_house := coalesce(v_is_house, false);
  v_release := lower(btrim(coalesce(v_p.release_sha256, '')));

  -- 2. the gate, in the route's order
  v_kind := case when v_is_house then 'house' else 'creator' end;
  if v_p.checkout_mode is null or v_p.checkout_mode not in ('live', 'sandbox') then
    v_reason := 'not_launched';
  elsif not coalesce(v_p.price_usd > 0 and v_p.price_usd < 'Infinity', false) then -- NaN sorts above Infinity
    v_reason := 'product_unpriced';
  elsif v_is_house then
    select lower(btrim(coalesce(h.sha256, ''))) into v_pin
    from public.house_release_pins h where h.product_id = v_p.id;
    if v_release !~ '^[0-9a-f]{64}$' or v_release = repeat('0', 64)
       or v_pin is null or v_pin !~ '^[0-9a-f]{64}$' or v_pin = repeat('0', 64)
       or v_pin <> v_release then
      v_reason := 'release_hash_mismatch';
    end if;
  else
    if v_p.creator_id is null then
      v_reason := 'owner_unresolvable';
    else
      select array_agg(k) into v_active
      from public.strict_active_consent_kinds(v_p.creator_id, v_p.id) k;
      if v_active is null
         or not (v_active @> array['C1_data_accuracy', 'C2_release_approval', 'C3_revenue_split']) then
        v_reason := 'consents_not_active';
      elsif v_release !~ '^[0-9a-f]{64}$' or v_release = repeat('0', 64) then
        v_reason := 'release_hash_mismatch';
      else
        -- The C2 head for this product: exactly one row that no same-kind row supersedes (strict, as consent-chain.ts).
        select count(*), max(lower(btrim(coalesce(c.document_sha256, ''))))
          into v_c2_heads, v_approved
        from public.consents c
        where c.creator_id = v_p.creator_id
          and c.product_id = v_p.id
          and c.kind = 'C2_release_approval'
          and not exists (
            select 1 from public.consents s
            where s.creator_id = v_p.creator_id
              and s.kind = c.kind
              and (s.supersedes = c.id or c.id = any (s.supersedes_ids))
          );
        if v_c2_heads <> 1 or v_approved is distinct from v_release then
          v_reason := 'release_hash_mismatch';
        end if;
      end if;
    end if;
  end if;

  -- 3. rails, only when the gate allows the product
  select coalesce(jsonb_agg(jsonb_build_object(
           'provider', r.provider,
           'weight', r.weight,
           'checkout_url', r.checkout_url,
           'active', r.active
         ) order by r.weight desc), '[]'::jsonb)
    into v_rails
  from public.product_rails r
  where r.product_id = v_p.id
    and r.active
    and v_reason is null;

  return jsonb_build_object(
    'status', 'ok',
    'product', jsonb_build_object(
      'id', v_p.id,
      'store_product_id', v_p.store_product_id,
      'checkout_mode', v_p.checkout_mode,
      'paddle_price_id', case when v_reason is null then v_p.paddle_price_id end,
      'price_usd', v_p.price_usd,
      'creators', jsonb_build_object('handle', v_handle, 'is_house', v_is_house)
    ),
    'gate', jsonb_build_object(
      'kind', v_kind,
      'allowed', v_reason is null,
      'reason', v_reason
    ),
    'rails', v_rails
  );
end;
$$;

revoke all on function public.checkout_snapshot(text) from public;
grant execute on function public.checkout_snapshot(text) to anon, authenticated;

comment on function public.checkout_snapshot(text) is
  'ADR-0079 option 1: checkout product, gate verdict and rails in one call. Returns no consent rows, hashes or creator ids. Refusal reasons are codes.';
