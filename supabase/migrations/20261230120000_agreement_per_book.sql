-- ADR 0118: each book has its own agreement PDF, and the share in it is the share that is booked.
--
-- Before: one PDF for every creator and book stood in the code, and nothing compared the share in it with creator_terms.
-- Now: 1. product_agreements names the PDF, its SHA-256, its title and the creator's share for a book. The operator writes it
--         (scripts/ops/record_agreement.ts); without a row no agreement is sent.
--      2. esign_envelopes keeps the SHA-256 and the share that were sent. Those rows never change, so a new PDF changes nothing signed.
--      3. revenue_agreement_state refuses an agreement whose share is not the share in creator_terms. Checkout, the launch command and
--         the database gate all ask that function.
-- Apply before the code that reads product_agreements is deployed. Old code on the new database still sends the old PDF, but without a
-- share, and an agreement without a share opens no sale. Safe to apply twice. No row changes.

create table if not exists public.product_agreements (
  product_id        uuid          primary key references public.products(id) on delete restrict,
  -- Bucket and object. Each part starts with a letter or digit, so "..", an empty part or a hidden name cannot leave the bucket.
  document_path     text          not null check (document_path ~ '^legal-docs(/[A-Za-z0-9][A-Za-z0-9._-]*)+[.]pdf$'),
  document_sha256   text          not null check (document_sha256 ~ '^[0-9a-f]{64}$'),
  document_title    text          not null check (length(btrim(document_title)) between 1 and 120),
  -- As written in the PDF. A house title has no agreement, so 0 is not a share here.
  creator_split_pct numeric(5,2)  not null check (creator_split_pct > 0 and creator_split_pct <= 100),
  created_at        timestamptz   not null default now(),
  updated_at        timestamptz   not null default now()
);

comment on table public.product_agreements is
  'The agreement PDF a creator is asked to sign for a book, and the share it names (ADR 0118). Written by the operator. Service role only.';

alter table public.product_agreements enable row level security;
revoke all on table public.product_agreements from public, anon, authenticated, service_role;
grant select, insert, update on table public.product_agreements to service_role;
-- Restrictive, as on the other server-only tables (20261118090100): a permissive policy added later still opens nothing.
drop policy if exists deny_client_product_agreements on public.product_agreements;
create policy deny_client_product_agreements on public.product_agreements as restrictive for all to anon, authenticated using (false) with check (false);

-- Empty on envelopes made before this change. revenue_agreement_state accepts none of those.
alter table public.esign_envelopes add column if not exists document_sha256 text
  constraint esign_envelopes_document_sha256_check check (document_sha256 ~ '^[0-9a-f]{64}$');
alter table public.esign_envelopes add column if not exists creator_split_pct numeric(5,2)
  constraint esign_envelopes_creator_split_pct_check check (creator_split_pct > 0 and creator_split_pct <= 100);

-- revenue_agreement_state from 20261224210000 with the share added. Its callers and grants stay the same.
create or replace function public.revenue_agreement_state(p_creator_id uuid, p_product_id uuid)
returns text
language plpgsql
volatile -- a fresh snapshot per statement, like launch_block_reason
set search_path = ''
as $$
declare
  v_modes  text[];
  v_signed numeric(5,2);
  v_booked numeric(5,2);
begin
  -- The unsuperseded C3 rows, by the same rule as the C2 head in launch_block_reason. The envelope must be for this book and this signer.
  select array_agg(coalesce(e.provider_mode, 'none')), min(e.creator_split_pct) into v_modes, v_signed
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

  if v_modes is distinct from array['live'] and v_modes is distinct from array['test'] then
    return 'revenue agreement (C3) has no recorded envelope';
  end if;
  if v_modes = array['test'] and not exists (select 1 from public.launch_gate_settings g where g.accept_test_agreements) then
    return 'revenue agreement (C3) was signed in test mode';
  end if;
  -- One row from here on, so v_signed is the share of the agreement in force.
  if v_signed is null then
    return 'revenue agreement (C3) has no recorded share';
  end if;

  -- The share a sale is booked with: latest effective_from <= now, as in launch_block_reason. Without one there is nothing to compare,
  -- and the callers refuse a missing share themselves.
  select ct.creator_split_pct into v_booked
  from public.creator_terms ct
  where ct.creator_id = p_creator_id
    and ct.product_id = p_product_id
    and ct.effective_from <= clock_timestamp()
  order by ct.effective_from desc
  limit 1;
  if v_booked <> v_signed then
    return 'creator terms do not match the signed revenue agreement (C3)';
  end if;
  return 'accepted';
end;
$$;

revoke all on function public.revenue_agreement_state(uuid, uuid) from public, anon, authenticated;
grant execute on function public.revenue_agreement_state(uuid, uuid) to service_role;

-- So the API sees the change at once, as in the other migrations.
notify pgrst, 'reload schema';
