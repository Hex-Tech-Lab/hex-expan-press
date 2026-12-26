-- The database checks what a creator's consent (C1, C2) says, whoever writes it.
--
-- Problem: the page asks for a full legal name and sends the version of the wording it showed, but submit_consent can also be called
-- directly with a signed-in session. It then took any version, a name such as "ab", and for C1 the fingerprint of any document.
--
-- Change: a trigger on new rows of public.consents, for C1 and C2 with decision 'given':
--   1. the typed name has two or more words, each with two or more characters that are not digits, signs of the plain keyboard, control
--      characters or invisible ones. This is a floor under isFullLegalName (src/domain/esign/legal_name.ts): every name the page takes
--      passes here, and the page stays the stricter of the two: only it refuses, for example, digits of other scripts and emoji;
--   2. the wording version is one that was released, in public.consent_wordings;
--   3. C1 has no document, so its fingerprint is all zeros.
-- A refusal is always recorded. C3 is not touched: esign_envelopes binds its wording. Stored rows are not read or changed.
--
-- A new wording: add its version here in a migration BEFORE consent.text_version changes, or signing stops with an error.
-- Safe to apply twice, and before or after a deploy, as long as the version in use is listed.

create table if not exists public.consent_wordings (
  version     text        primary key check (version ~ '^v[0-9]+([.][0-9]+)*$'),
  released_at timestamptz not null default now()
);
comment on table public.consent_wordings is
  'Released versions of the creator consent wording (C1, C2). A new consent must name one. Filled by migrations only.';

insert into public.consent_wordings (version) values ('v1.1') on conflict (version) do nothing;

drop trigger if exists consent_wordings_append_only on public.consent_wordings;
create trigger consent_wordings_append_only before update or delete on public.consent_wordings
  for each row execute function private.forbid_mutation();
-- A row trigger does not fire on truncate.
drop trigger if exists consent_wordings_no_truncate on public.consent_wordings;
create trigger consent_wordings_no_truncate before truncate on public.consent_wordings
  for each statement execute function private.forbid_mutation();

alter table public.consent_wordings enable row level security;
revoke all on table public.consent_wordings from public, anon, authenticated, service_role;
grant select on table public.consent_wordings to service_role;
drop policy if exists deny_client_consent_wordings on public.consent_wordings;
create policy deny_client_consent_wordings on public.consent_wordings as restrictive for all to anon, authenticated using (false) with check (false);

-- The spaces are those of JavaScript's \s, so a name typed with a no-break space passes here as it does on the page. They are written out:
-- what \s means in PostgreSQL depends on the database's locale. The last three lines of the first list are the control and invisible
-- characters of Unicode (categories Cc and Cf) above the plain keyboard.
create or replace function private.is_plausible_full_name(p_name text) returns boolean
language sql immutable set search_path = '' as $$
  select count(*) >= 2 and bool_and(
           w !~ ('[\u0001-\u001f0-9!-&(-,./:-@\[-`{-\u007f'
             || '\u0080-\u009f\u00ad\u0600-\u0605\u061c\u06dd\u070f\u0890\u0891\u08e2\u180e'
             || '\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufff9-\ufffb\U000110bd\U000110cd'
             || '\U00013430-\U0001343f\U0001bca0-\U0001bca3\U0001d173-\U0001d17a\U000e0001\U000e0020-\U000e007f]')
           and w !~ '^[''’-]'
           and length(regexp_replace(w, '[''’-]', '', 'g')) >= 2)
  from regexp_split_to_table(p_name, '[ \t\n\v\f\r\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+') as w
  where w <> ''
$$;

-- security definer: it reads consent_wordings, which the person who signs may not read.
create or replace function private.check_consent_inputs() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if private.is_plausible_full_name(new.typed_name) is not true then
    raise exception 'consent needs a full legal name' using errcode = 'check_violation';
  end if;
  if not exists (select 1 from public.consent_wordings v where v.version = new.text_version) then
    raise exception 'consent wording version is not released' using errcode = 'check_violation';
  end if;
  if new.kind = 'C1_data_accuracy' and new.document_sha256 <> repeat('0', 64) then
    raise exception 'C1_data_accuracy has no document' using errcode = 'check_violation';
  end if;
  return new;
end $$;

revoke all on function private.is_plausible_full_name(text) from public, anon, authenticated;
revoke all on function private.check_consent_inputs() from public, anon, authenticated;

drop trigger if exists consents_check_inputs on public.consents;
create trigger consents_check_inputs before insert on public.consents
  for each row when (new.kind in ('C1_data_accuracy', 'C2_release_approval') and new.decision = 'given')
  execute function private.check_consent_inputs();

notify pgrst, 'reload schema';
