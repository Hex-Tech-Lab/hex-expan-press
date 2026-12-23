-- Launch gate creator_terms check; see ADR 0100 (private register).
-- Replaces launch_block_reason from 20261119130000 with the same volatility,
-- invoker security, search_path, and grants. No data is changed or inserted.
-- Already-live products are unaffected until an insert or update of
-- checkout_mode, release_sha256, or creator_id triggers enforce_launch_gate.

create or replace function public.launch_block_reason(p_product_id uuid, p_creator_id uuid, p_release_sha256 text)
returns text
language plpgsql
volatile -- each statement takes a fresh snapshot, so rows committed while the
         -- caller waited on the consent locks are seen
set search_path = ''
as $$
declare
  v_release text := lower(btrim(coalesce(p_release_sha256, '')));
  v_house boolean;
  v_pinned text;
  v_approved text;
  v_active text[];
  v_split numeric(5,2);
begin
  if p_creator_id is null then
    return 'product has no owner';
  end if;
  if v_release !~ '^[0-9a-f]{64}$' or v_release = repeat('0', 64) then
    return 'product has no valid release_sha256';
  end if;

  select c.is_house into v_house from public.creators c where c.id = p_creator_id;
  if coalesce(v_house, false) then
    select lower(btrim(hp.sha256)) into v_pinned
    from public.house_release_pins hp
    where hp.product_id = p_product_id;
    if v_pinned is distinct from v_release then
      return 'house release hash does not match the pinned release file';
    end if;
  else
    select array_agg(k) into v_active from public.strict_active_consent_kinds(p_creator_id, p_product_id) k;
    if v_active is null
       or not (v_active @> array['C1_data_accuracy', 'C2_release_approval', 'C3_revenue_split']) then
      return 'required consents (C1/C2/C3) are not all active';
    end if;

    -- C2 is active, so it has exactly one product-scoped head.
    select lower(btrim(coalesce(c.document_sha256, ''))) into v_approved
    from public.consents c
    where c.creator_id = p_creator_id
      and c.product_id = p_product_id
      and c.kind = 'C2_release_approval'
      and not exists (
        select 1 from public.consents s
        where s.creator_id = p_creator_id
          and s.kind = c.kind
          and (s.supersedes = c.id or c.id = any (s.supersedes_ids))
      );

    if v_approved is distinct from v_release then
      return 'release hash mismatch: C2 approved a different release';
    end if;
  end if;

  -- Latest effective_from <= now applies; future rows are ignored. See ADR 0100 (private register).
  select ct.creator_split_pct into v_split
  from public.creator_terms ct
  where ct.creator_id = p_creator_id
    and ct.product_id = p_product_id
    and ct.effective_from <= clock_timestamp()
  order by ct.effective_from desc
  limit 1;

  if v_split is null then
    return 'creator terms missing';
  end if;
  if coalesce(v_house, false) then
    if v_split <> 0 then
      return 'creator terms do not match the owner type';
    end if;
  elsif v_split <= 0 then
    return 'creator terms do not match the owner type';
  end if;

  return null;
end;
$$;

revoke all on function public.launch_block_reason(uuid, uuid, text) from public, anon, authenticated;
