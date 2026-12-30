-- ADR 0118: each book has its own agreement PDF, and the share in it is the share that is booked.
--
-- Before: one PDF for every creator and book stood in the code, and nothing compared the share in it with creator_terms.
-- Now: 1. product_agreements names the PDF, its SHA-256, its title and the creator's share for a book. The operator writes it
--         (scripts/ops/record_agreement.ts); without a row no agreement is sent.
--      2. esign_envelopes keeps the SHA-256 and the share that were sent. Those rows never change, so a new PDF changes nothing signed.
--         A request for another PDF or share than the recorded one is not stored, and what is not stored is not sent.
--      3. revenue_agreement_state refuses an agreement that is not the recorded PDF and share, or whose share is not the share in creator_terms.
--         Checkout, the launch command and the database gate all ask that function.
--      4. creator_terms takes no share other than the signed one, and keeps its rows for a signed book.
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

-- The recorded agreement can be replaced while a request for it is being made. The row lock lets one of the two go first: either the
-- request is stored before the replacement, and record_agreement.ts finds it, or it is refused here. A request without a SHA-256 comes
-- from code older than this file and opens no sale.
create or replace function public.esign_envelope_is_recorded_agreement()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.document_sha256 is null then
    return new;
  end if;
  perform 1 from public.product_agreements pa
  where pa.product_id = new.product_id and pa.document_sha256 = new.document_sha256 and pa.creator_split_pct = new.creator_split_pct
  for share;
  if not found then
    raise exception 'esign_envelopes: this is not the agreement recorded for the book' using errcode = 'check_violation';
  end if;
  return new;
end;
$$;
revoke all on function public.esign_envelope_is_recorded_agreement() from public, anon, authenticated;
drop trigger if exists esign_envelopes_recorded_agreement on public.esign_envelopes;
create trigger esign_envelopes_recorded_agreement before insert on public.esign_envelopes
  for each row execute function public.esign_envelope_is_recorded_agreement();

-- The agreement (C3) in force for a book, with what was sent for it. The one place that decides which rows are in force, for the two
-- functions below. No row: nothing signed. More than one: the chain is broken, and the callers refuse.
create or replace function public.agreement_in_force(p_creator_id uuid, p_product_id uuid)
returns table (decision text, provider_mode text, document_sha256 text, creator_split_pct numeric)
language sql
volatile -- a fresh snapshot per statement, like launch_block_reason
set search_path = ''
as $$
  -- The unsuperseded C3 rows, by the same rule as the C2 head in launch_block_reason. The envelope must be for this book and this signer.
  select c.decision, e.provider_mode, e.document_sha256, e.creator_split_pct
  from public.consents c
  left join public.esign_envelopes e
    on e.provider = c.auth_provider
   and e.envelope_id = c.external_ref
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
$$;
revoke all on function public.agreement_in_force(uuid, uuid) from public, anon, authenticated;
grant execute on function public.agreement_in_force(uuid, uuid) to service_role;

-- revenue_agreement_state from 20261224210000 with the PDF and the share added. Its callers and grants stay the same.
create or replace function public.revenue_agreement_state(p_creator_id uuid, p_product_id uuid)
returns text
language plpgsql
volatile -- a fresh snapshot per statement, like launch_block_reason
set search_path = ''
as $$
declare
  v_modes    text[];
  v_sha      text;
  v_signed   numeric(5,2);
  v_booked   numeric(5,2);
  v_now      timestamptz := clock_timestamp();
begin
  select array_agg(coalesce(a.provider_mode, 'none')), min(a.document_sha256), min(a.creator_split_pct) into v_modes, v_sha, v_signed
  from public.agreement_in_force(p_creator_id, p_product_id) a;

  if v_modes is distinct from array['live'] and v_modes is distinct from array['test'] then
    return 'revenue agreement (C3) has no recorded envelope';
  end if;
  -- One row from here on, so v_sha and v_signed are those of the agreement in force.
  if v_signed is null or v_sha is null then
    return 'revenue agreement (C3) has no recorded share';
  end if;
  -- A PDF that was replaced can still be signed at the provider. It opens no sale. The same PDF with another recorded share is another
  -- agreement too. Without a row there is nothing it could be.
  if not exists (
    select 1 from public.product_agreements pa
    where pa.product_id = p_product_id and pa.document_sha256 = v_sha and pa.creator_split_pct = v_signed
  ) then
    return 'revenue agreement (C3) is not the one recorded for this book';
  end if;

  -- The share a sale is booked with: latest effective_from <= now, as in launch_block_reason. Without one there is nothing to compare,
  -- and the callers refuse a missing share themselves.
  select ct.creator_split_pct into v_booked
  from public.creator_terms ct
  where ct.creator_id = p_creator_id
    and ct.product_id = p_product_id
    and ct.effective_from <= v_now
  order by ct.effective_from desc
  limit 1;
  -- A share with a later date can have been written before the creator signed. Checkouts opened today are still paid after that date.
  if v_booked <> v_signed or exists (
    select 1 from public.creator_terms ct
    where ct.creator_id = p_creator_id
      and ct.product_id = p_product_id
      and ct.effective_from > v_now
      and ct.creator_split_pct <> v_signed
  ) then
    return 'creator terms do not match the signed revenue agreement (C3)';
  end if;
  -- Last, because the creator pages report every refusal but this one: a wrong PDF or share must not hide behind it.
  if v_modes = array['test'] and not exists (select 1 from public.launch_gate_settings g where g.accept_test_agreements) then
    return 'revenue agreement (C3) was signed in test mode';
  end if;
  return 'accepted';
end;
$$;

revoke all on function public.revenue_agreement_state(uuid, uuid) from public, anon, authenticated;
grant execute on function public.revenue_agreement_state(uuid, uuid) to service_role;

-- A sale is booked with the share in force when it is paid, which can be long after the checkout asked revenue_agreement_state. So a share
-- other than the signed one is refused when it is written, also with a date in the future. To change a share, the creator signs first.
-- Taking the signed share away would bring an older one back, so a signed book's rows are not deleted and keep their book and date.
-- A wrong later share is corrected in its own row.
-- Nothing signed yet, or an older agreement without a recorded share: any share can be written, and revenue_agreement_state decides later.
create or replace function public.creator_terms_match_agreement()
returns trigger
language plpgsql
security definer -- the writer of a share needs no right to read consents
set search_path = ''
as $$
declare
  v_book uuid;
begin
  -- The lock and the guard of submit_consent (20261225040000): a signature and a new share of the same book go one after the other, so the
  -- second sees the first. In a fixed order, because an update can name two books.
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'creator_terms requires READ COMMITTED' using errcode = 'serialization_failure';
  end if;
  for v_book in
    select distinct b from unnest(array[case when tg_op <> 'INSERT' then old.product_id end, case when tg_op <> 'DELETE' then new.product_id end]) b
    where b is not null order by b
  loop
    perform pg_advisory_xact_lock(hashtextextended(v_book::text || ':C3_revenue_split', 0));
  end loop;
  if (tg_op = 'DELETE' or (tg_op = 'UPDATE'
      and (new.creator_id, new.product_id, new.effective_from) is distinct from (old.creator_id, old.product_id, old.effective_from)))
    and exists (
      select 1 from public.agreement_in_force(old.creator_id, old.product_id) a where a.decision = 'given' and a.creator_split_pct is not null
    )
  then
    raise exception 'creator_terms: this book has a signed agreement, so its rows stay' using errcode = 'check_violation';
  end if;
  if tg_op = 'DELETE' then
    return old;
  end if;
  if exists (
    select 1 from public.agreement_in_force(new.creator_id, new.product_id) a
    where a.decision = 'given' and a.creator_split_pct <> new.creator_split_pct
  ) then
    raise exception 'creator_terms: the share is not the one in the signed agreement of this book' using errcode = 'check_violation';
  end if;
  return new;
end;
$$;
revoke all on function public.creator_terms_match_agreement() from public, anon, authenticated;
drop trigger if exists creator_terms_match_agreement on public.creator_terms;
create trigger creator_terms_match_agreement before insert or update or delete on public.creator_terms
  for each row execute function public.creator_terms_match_agreement();

-- So the API sees the change at once, as in the other migrations.
notify pgrst, 'reload schema';
