-- What a signed-in creator cannot write into the evidence, and how large an answer may be (ADR 0122).
--
-- Problem: submit_consent and submit_review_answer can be called directly with a creator's own session.
--   1. submit_consent then stored any IP address and any browser the caller named, as the evidence of consents C1 and C2.
--   2. submit_review_answer took a text of any length, and a choice the question does not offer. Answers can never be deleted.
--
-- Change, by triggers, so the two functions stay as they are:
--   1. The address and the browser of a consent are kept only when the server writes it (service_role). From anybody else they are left
--      empty: an empty field says "not known", a made-up one would be believed. The consent itself stays valid.
--   2. An answer has at most 10000 characters, and a choice must be one of the question's options.
-- Stored rows are not read or changed. Safe to apply twice. Apply it with the code of the same pull request, before or after: older code
-- still signs, with an empty address and browser.

create or replace function private.consent_origin_from_server() returns trigger
language plpgsql set search_path = '' as $$
begin
  if coalesce((select auth.role()), '') <> 'service_role' then
    new.ip := null;
    new.user_agent := null;
  end if;
  return new;
end $$;

-- security definer: it reads the question, whoever writes.
create or replace function private.check_answer_input() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if length(new.free_text) > 10000 then
    raise exception 'the answer is too long' using errcode = 'check_violation';
  end if;
  if new.choice is not null and not exists (
    select 1
    from public.review_items i
    cross join lateral jsonb_array_elements(case when jsonb_typeof(i.options) = 'array' then i.options else '[]'::jsonb end) as o(option)
    where i.id = new.item_id and btrim(o.option ->> 'key') = new.choice
  ) then
    raise exception 'the choice is not one of this question' using errcode = 'check_violation';
  end if;
  return new;
end $$;

revoke all on function private.consent_origin_from_server() from public, anon, authenticated;
revoke all on function private.check_answer_input() from public, anon, authenticated;

drop trigger if exists consents_origin_from_server on public.consents;
create trigger consents_origin_from_server before insert on public.consents
  for each row execute function private.consent_origin_from_server();

drop trigger if exists review_answers_check_input on public.review_answers;
create trigger review_answers_check_input before insert on public.review_answers
  for each row execute function private.check_answer_input();

notify pgrst, 'reload schema';
