-- What consent C1 ("my answers to the review questions are true") stands on (ADR 0120).
--
-- Problem: submit_consent took C1 while questions were still open, and submit_review_answer took another answer to a question the creator
-- had already signed for. The website refuses the second, but reads and writes in two steps, and each person saw only their own answers.
--
-- Change, for every writer, by triggers on the two tables (submit_consent and submit_review_answer are not touched):
--   1. C1 with decision 'given' needs an answer to every question that is shown. A question is shown when it points to a page of the book;
--      private.review_item_is_shown is the same rule as anchorPageOf (web/src/lib/review-anchor.ts). A book whose questions all point to no
--      page has nothing to sign yet. A book without questions can be signed.
--   2. A question is closed once an answer to it stands under C1 in force: no further answer. A question that was added or first answered
--      later stays open, and a new C1 covers it. A question that is not shown takes no answer: it would be signed for unseen.
--   3. Both take the lock of submit_consent for this book and C1, and both times are taken under that lock. So an answer from before the
--      signature always has the earlier time, and one from after it the later.
-- Also: every member of a creator reads all answers about the creator's books, as with the questions and the consents; and the private
-- bucket for the agreements (record_agreement.ts) exists by migration.
-- Stored rows are not read or changed. Safe to apply twice. Apply it before the code (ADR 0120).

create or replace function private.is_page_number(p_value jsonb) returns boolean
language sql immutable set search_path = '' as $$
  select case when jsonb_typeof(p_value) = 'number'
    then p_value::numeric > 0 and p_value::numeric = trunc(p_value::numeric) and p_value::numeric <= 9007199254740991
    else false end
$$;

create or replace function private.review_item_is_shown(p_anchor jsonb) returns boolean
language sql immutable set search_path = '' as $$
  select coalesce(private.is_page_number(p_anchor -> 'touchpoints' -> 0 -> 'page'), false)
      or coalesce(private.is_page_number(p_anchor -> 'page'), false)
$$;

-- security definer in both: they read what the person who writes may not read, or not completely.
create or replace function private.check_c1_answers() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'a consent requires READ COMMITTED' using errcode = 'serialization_failure';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(new.product_id::text || ':C1_data_accuracy', 0));
  new.signed_at := clock_timestamp();
  if exists (select 1 from public.review_items i where i.product_id = new.product_id)
     and not exists (select 1 from public.review_items i where i.product_id = new.product_id and private.review_item_is_shown(i.anchor)) then
    raise exception 'C1_data_accuracy: the review questions are not ready' using errcode = 'check_violation';
  end if;
  if exists (
    select 1 from public.review_items i
    where i.product_id = new.product_id
      and private.review_item_is_shown(i.anchor)
      and not exists (select 1 from public.review_answers a where a.item_id = i.id)
  ) then
    raise exception 'C1_data_accuracy: review questions are still open' using errcode = 'check_violation';
  end if;
  return new;
end $$;

create or replace function private.check_answer_is_open() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_product uuid;
  v_creator uuid;
  v_heads   integer;
  v_given   boolean;
  v_signed  timestamptz;
begin
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'an answer requires READ COMMITTED' using errcode = 'serialization_failure';
  end if;
  select i.product_id into v_product from public.review_items i where i.id = new.item_id;
  if v_product is null then
    return new; -- the foreign key refuses it
  end if;
  perform pg_advisory_xact_lock(hashtextextended(v_product::text || ':C1_data_accuracy', 0));
  new.answered_at := clock_timestamp();
  select p.creator_id into v_creator from public.products p where p.id = v_product; -- under the lock, as it can change
  if not exists (select 1 from public.review_items i where i.id = new.item_id and private.review_item_is_shown(i.anchor)) then
    raise exception 'the question is not shown yet' using errcode = 'check_violation';
  end if;

  -- C1 in force: one head for this book, given. Supersession is creator-wide, the rule of strict_active_consent_kinds.
  select count(*), bool_and(c.decision = 'given'), max(c.signed_at) into v_heads, v_given, v_signed
  from public.consents c
  where c.creator_id = v_creator
    and c.product_id = v_product
    and c.kind = 'C1_data_accuracy'
    and not exists (
      select 1 from public.consents s
      where s.creator_id = v_creator and s.kind = c.kind and (s.supersedes = c.id or c.id = any (s.supersedes_ids))
    );
  if v_heads = 1 and v_given
     and exists (select 1 from public.review_answers a where a.item_id = new.item_id and a.answered_at <= v_signed) then
    raise exception 'the creator has already signed for the answer to this question' using errcode = 'check_violation';
  end if;
  if v_heads = 1 and v_given then
    -- Also when the server's clock was set back: an answer from after the signature never has the earlier or the same time.
    new.answered_at := greatest(new.answered_at, v_signed + interval '1 microsecond');
  end if;
  return new;
end $$;

revoke all on function private.is_page_number(jsonb) from public, anon, authenticated;
revoke all on function private.review_item_is_shown(jsonb) from public, anon, authenticated;
revoke all on function private.check_c1_answers() from public, anon, authenticated;
revoke all on function private.check_answer_is_open() from public, anon, authenticated;

drop trigger if exists consents_c1_needs_answers on public.consents;
create trigger consents_c1_needs_answers before insert on public.consents
  for each row when (new.kind = 'C1_data_accuracy' and new.decision = 'given')
  execute function private.check_c1_answers();

drop trigger if exists review_answers_open_only on public.review_answers;
create trigger review_answers_open_only before insert on public.review_answers
  for each row execute function private.check_answer_is_open();

-- review_items has its own policy (the creator's books), and it applies inside this one.
drop policy if exists review_answers_read on public.review_answers;
create policy review_answers_read on public.review_answers for select to authenticated
  using (item_id in (select i.id from public.review_items i));

-- The agreements of the books. Read and written with the service key only, so there is no policy for anybody else.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('legal-docs', 'legal-docs', false, 20971520, array['application/pdf'])
on conflict (id) do update
  set public             = excluded.public,
      file_size_limit    = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

notify pgrst, 'reload schema';
