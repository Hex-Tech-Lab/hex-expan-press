-- ADR 0115 (private register), amendment 2: of two signed revenue agreements (C3), the one made last is in force.
-- Amendment 4: an agreement signed with a test key never retires a live one, whichever was made last.
--
-- Problem: submit_consent lets the consent it records retire every earlier one. When a creator signs two agreements and the older one
-- is processed later (a repeated job, the daily check), the older one replaced the newer, with its older wording or key mode.
--
-- Change, in submit_consent only: a C3 whose envelope was made before the agreement in force (or before a recorded refusal) is stored
-- as already retired. So is a test agreement while a live one is in force. It names itself in supersedes_ids; every reader, in SQL and
-- TypeScript, already reads that as retired.
-- Signature, grants, checks and the advisory lock are those of 20261116142329. No table changes and no row changes.
-- Needs 20261224191500 (esign_envelopes). Safe to apply before or after a deploy, and safe to apply twice.

create or replace function public.submit_consent(
  p_product_id uuid,
  p_kind text,
  p_decision text,
  p_text_version text,
  p_document_sha256 text,
  p_typed_name text,
  p_ip inet,
  p_user_agent text,
  p_auth_provider text,
  p_external_ref text default null,
  p_evidence_path text default null,
  p_user_id uuid default null
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  caller      uuid := (select auth.uid());
  is_service  boolean := (coalesce((select auth.role()) = 'service_role', false) or current_user = 'service_role');
  v_creator   uuid;
  v_consent   uuid;
  v_supersedes uuid;
  v_heads     uuid[] := '{}';
  v_signer    uuid;
  v_release   text;
  v_auth_provider text := p_auth_provider;
  v_external_ref  text := p_external_ref;
  v_evidence_path text := p_evidence_path;
  v_made_at       timestamptz;
  v_mode          text;
  v_late          boolean := false;
begin
  if caller is null and not is_service then
    raise exception 'not authenticated';
  end if;

  if is_service then
    -- service_role (backend webhook/system): resolve creator directly from the product
    select p.creator_id into v_creator
    from public.products p
    where p.id = p_product_id;
  else
    -- Verify product belongs to caller's creators
    select p.creator_id into v_creator
    from public.products p
    where p.id = p_product_id
      and p.creator_id in (select private.my_creator_ids());
  end if;

  if v_creator is null then
    raise exception 'product not found or not authorized';
  end if;

  -- Signer identity is never guessed (sharp-edges audit 2026-10-01): an end user
  -- always signs as themselves (p_user_id is ignored); the service role must name
  -- the signer explicitly, and that user must belong to the product's creator.
  if is_service then
    if p_user_id is null then
      raise exception 'service-role consent requires p_user_id';
    end if;
    if not exists (
      select 1 from public.creator_users cu
      where cu.creator_id = v_creator and cu.user_id = p_user_id
    ) then
      raise exception 'p_user_id is not a member of the product''s creator';
    end if;
    v_signer := p_user_id;
  else
    v_signer := caller;
  end if;

  if p_kind not in ('C1_data_accuracy', 'C2_release_approval', 'C3_revenue_split') then
    raise exception 'invalid consent kind';
  end if;

  if p_decision not in ('given', 'refused') then
    raise exception 'invalid decision';
  end if;

  if p_kind = 'C3_revenue_split' and not is_service then
    raise exception 'C3_revenue_split can only be recorded by the e-sign webhook';
  end if;

  if p_kind = 'C2_release_approval' and p_decision = 'given' and (
       p_document_sha256 is null
       or p_document_sha256 !~ '^[0-9a-f]{64}$'
       or p_document_sha256 = repeat('0', 64)
     ) then
    raise exception 'C2_release_approval requires the release PDF sha256';
  end if;

  -- F2: a C2 approval must be for the release actually on file, not any hash.
  if p_kind = 'C2_release_approval' and p_decision = 'given' then
    select lower(p.release_sha256) into v_release
    from public.products p
    where p.id = p_product_id;
    if v_release is null or v_release <> p_document_sha256 then
      raise exception 'C2_release_approval sha256 does not match the product release';
    end if;
  end if;

  -- F2: end users cannot assert provenance — auth provider comes from their JWT,
  -- and external_ref / evidence_path are reserved for the service role.
  if not is_service then
    v_auth_provider := coalesce((select auth.jwt()) -> 'app_metadata' ->> 'provider', 'unknown');
    v_external_ref  := null;
    v_evidence_path := null;
  end if;

  -- evidence_path contract: must be <signer-user-uuid>/<envelope-id>.pdf and the
  -- user segment must match the resolved signer.
  if v_evidence_path is not null then
    if v_evidence_path !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[A-Za-z0-9_-]{1,128}\.pdf$' then
      raise exception 'evidence_path must be <user-uuid>/<envelope-id>.pdf';
    end if;
    if split_part(v_evidence_path, '/', 1)::uuid <> v_signer then
      raise exception 'evidence_path user does not match the signer';
    end if;
    -- The envelope segment must name the same envelope as external_ref (the F5 replay key).
    if v_external_ref is null or split_part(v_evidence_path, '/', 2) <> v_external_ref || '.pdf' then
      raise exception 'evidence_path envelope does not match external_ref';
    end if;
  end if;

  if p_typed_name is null or length(trim(p_typed_name)) < 2 then
    raise exception 'typed name must be at least 2 characters';
  end if;

  -- MVCC guard (same pattern as enforce_launch_gate, 20261011000000): under
  -- REPEATABLE READ or SERIALIZABLE the snapshot predates the advisory lock,
  -- so a concurrent submit committed while waiting would be invisible and fork.
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'submit_consent requires READ COMMITTED; retry for product %', p_product_id
      using errcode = 'serialization_failure';
  end if;

  -- F6 (sprint10): serialize concurrent submits for the same (product, kind) so two
  -- transactions can never both read the same prior heads and insert two live heads.
  perform pg_advisory_xact_lock(hashtextextended(p_product_id::text || ':' || p_kind, 0));

  -- Current heads of this (product, kind), with supersession resolved creator-wide
  -- exactly as the readers resolve it: a row is retired when a same-creator,
  -- same-kind row names it in supersedes or supersedes_ids. The new row retires
  -- EVERY head (supersedes_ids); `supersedes` keeps the newest head for history.
  -- id DESC tie-breaker: two rows can share signed_at (same-millisecond inserts);
  -- without the tie-break the order is nondeterministic across replays.
  v_heads := array(
    select c.id
    from public.consents c
    where c.creator_id = v_creator
      and c.product_id = p_product_id
      and c.kind = p_kind::public.consent_kind
      and not exists (
        select 1 from public.consents s
        where s.creator_id = v_creator
          and s.kind = c.kind
          and (s.supersedes = c.id or c.id = any (s.supersedes_ids))
      )
    order by c.signed_at desc, c.id desc
  );
  v_supersedes := v_heads[1];
  v_consent := gen_random_uuid();

  -- ADR 0115 amendments 2 and 4: of two signed agreements the live one is in force before the one signed with a test key, and of two
  -- with the same key mode the one MADE last, not the one recorded last. An agreement can be recorded late, by a repeated job or the
  -- daily check. One that does not win is kept as evidence: it names itself in supersedes_ids, so every reader sees it as retired, and
  -- the head stays. A refusal beats every agreement made before it, also when a later agreement has retired that refusal. A refusal,
  -- and a consent without a recorded envelope, count from when they were recorded.
  if p_kind = 'C3_revenue_split' and p_decision = 'given' then
    select e.created_at, e.provider_mode into v_made_at, v_mode
    from public.esign_envelopes e
    where e.provider = v_auth_provider
      and e.envelope_id = v_external_ref
      and e.kind = p_kind::public.consent_kind
      and e.product_id = p_product_id
      and e.signer_id = v_signer;

    v_late := v_made_at is not null and (
      exists (
        select 1
        from public.consents c
        where c.creator_id = v_creator
          and c.product_id = p_product_id
          and c.kind = p_kind::public.consent_kind
          and c.decision = 'refused'
          and c.signed_at > v_made_at
      )
      or exists (
        select 1
        from public.consents c
        left join public.esign_envelopes e
          on e.provider = c.auth_provider
         and e.envelope_id = c.external_ref
         and e.kind = c.kind
         and e.product_id = c.product_id
         and e.signer_id = c.signed_by
        where c.id = any (v_heads)
          and c.decision = 'given'
          and case
                when e.provider_mode <> v_mode then e.provider_mode = 'live'
                else coalesce(e.created_at, c.signed_at) > v_made_at
              end
      )
    );
    if v_late then
      v_supersedes := null;
      v_heads := array[v_consent];
    end if;
  end if;

  -- clock_timestamp(), not the column default now(): now() is transaction-start
  -- time, so a transaction that waited on the advisory lock would otherwise carry
  -- a signed_at OLDER than the head it supersedes — breaking the signed_at-desc
  -- head ordering the launch gate (payments/src/launch_gate.ts) and this RPC both rely on.
  insert into public.consents (
    id, kind, product_id, creator_id, decision, text_version,
    document_sha256, typed_name, signed_at, signed_by, auth_provider, ip, user_agent,
    external_ref, evidence_path, supersedes, supersedes_ids
  )
  values (
    v_consent, p_kind::public.consent_kind, p_product_id, v_creator, p_decision, p_text_version,
    p_document_sha256, p_typed_name,
    clock_timestamp(),
    v_signer,
    v_auth_provider, p_ip, p_user_agent,
    v_external_ref, v_evidence_path, v_supersedes, v_heads
  );

  -- `at` stamped with clock_timestamp() explicitly: the column default is
  -- now() (transaction START), and this transaction waited on the advisory
  -- lock — an audit entry timestamped before the record it describes would
  -- be indistinguishable from an ordering bug (external review PR #78).
  insert into public.audit_log (actor, creator_id, event, details, at)
  values (v_signer, v_creator, 'consent_submitted',
          jsonb_build_object('consent_id', v_consent, 'kind', p_kind, 'decision', p_decision,
                             'via_service_role', is_service, 'recorded_late', v_late),
          clock_timestamp());

  return v_consent;
end $$;

revoke all on function public.submit_consent(uuid, text, text, text, text, text, inet, text, text, text, text, uuid) from public, anon;
grant execute on function public.submit_consent(uuid, text, text, text, text, text, inet, text, text, text, text, uuid) to authenticated, service_role;

notify pgrst, 'reload schema';
