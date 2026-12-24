-- ADR 0115 (private register), step 4: a creator's book is for sale only on a revenue agreement (C3) signed on a live envelope.
-- A signature made with a test key has no legal force. The facts come from public.esign_envelopes, my own record of each envelope,
-- never from the provider's message. A C3 without a recorded envelope is refused too.
-- House titles have no creator agreement and are unaffected.
-- Apply before the code that calls revenue_agreement_state is deployed: without the function that code refuses every creator title.

-- One row switches test agreements on, for the test database only. No row means off, so a live database needs nothing. This file
-- writes no row, and service_role may only read it: an operator turns it on by hand, with a reason.
create table if not exists public.launch_gate_settings (
  only_row               boolean     primary key default true check (only_row),
  accept_test_agreements boolean     not null,
  reason                 text        not null check (length(btrim(reason)) >= 1),
  created_at             timestamptz not null default now()
);
comment on table public.launch_gate_settings is
  'At most one row. accept_test_agreements lets test-key agreements open the launch gate; for the test database only. No row means off.';

alter table public.launch_gate_settings enable row level security;
revoke all on table public.launch_gate_settings from public, anon, authenticated, service_role;
grant select on table public.launch_gate_settings to service_role;
drop policy if exists deny_client_launch_gate_settings on public.launch_gate_settings;
create policy deny_client_launch_gate_settings on public.launch_gate_settings as restrictive for all to anon, authenticated using (false) with check (false);

-- The one rule, asked by launch_block_reason below, the operator's launch command and checkout. It always answers with a text:
-- only 'accepted' passes, so a missing answer can never be read as a yes. It judges the envelope only; whether C3 is given
-- is strict_active_consent_kinds' question, which each caller asks first.
create or replace function public.revenue_agreement_state(p_creator_id uuid, p_product_id uuid)
returns text
language plpgsql
volatile -- a fresh snapshot per statement, like launch_block_reason
set search_path = ''
as $$
declare
  v_modes text[];
begin
  -- The unsuperseded C3 rows, by the same rule as the C2 head in launch_block_reason. The envelope must be for this book and this signer.
  select array_agg(coalesce(e.provider_mode, 'none')) into v_modes
  from public.consents c
  left join public.esign_envelopes e
    on e.envelope_id = c.external_ref
   and e.kind = c.kind
   and e.product_id = c.product_id
   and e.signer_id = c.signed_by
  where c.creator_id = p_creator_id
    and c.product_id = p_product_id
    and c.kind = 'C3_revenue_split'
    and not exists (
      select 1 from public.consents s
      where s.creator_id = p_creator_id
        and s.kind = c.kind
        and (s.supersedes = c.id or c.id = any (s.supersedes_ids))
    );

  if v_modes = array['live'] then
    return 'accepted';
  end if;
  if v_modes = array['test'] then
    if exists (select 1 from public.launch_gate_settings g where g.accept_test_agreements) then
      return 'accepted';
    end if;
    return 'revenue agreement (C3) was signed in test mode';
  end if;
  return 'revenue agreement (C3) has no recorded envelope';
end;
$$;

revoke all on function public.revenue_agreement_state(uuid, uuid) from public, anon, authenticated;
grant execute on function public.revenue_agreement_state(uuid, uuid) to service_role;

-- launch_block_reason from 20261223200000 with one added check, after the C2 release check.
-- Books already live are unaffected until checkout_mode, release_sha256 or creator_id changes; checkout asks on every purchase.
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
  v_agreement text;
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

    v_agreement := public.revenue_agreement_state(p_creator_id, p_product_id);
    if v_agreement is distinct from 'accepted' then
      return coalesce(v_agreement, 'revenue agreement (C3) could not be checked');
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

-- So the API sees the change at once, as in the other migrations.
notify pgrst, 'reload schema';
