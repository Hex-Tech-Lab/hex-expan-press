-- ADR 0115 (private register), step 2: my own record of each e-sign envelope, written when the envelope is created.
-- The provider's completion message does not say which book or person an envelope belongs to, and carries no wording version and
-- no test marker. The webhook reads those facts here, never from the message.
-- B2B only. Service role only. Append-only: a stored envelope is evidence and is never changed or removed.

create table if not exists public.esign_envelopes (
  provider      text                not null check (provider = lower(btrim(provider)) and length(provider) >= 1),
  -- Same shape the evidence path accepts (CONSENT_EVIDENCE_SEGMENT_CONTRACT), so a stored envelope can always name its PDF.
  envelope_id   text                not null check (envelope_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  kind          public.consent_kind not null,
  product_id    uuid                not null references public.products(id) on delete restrict,
  signer_id     uuid                not null references auth.users(id) on delete restrict,
  text_version  text                not null check (text_version ~ '^v[0-9]+([.][0-9]+)*$'),
  -- From the API key used to create the envelope. A test signature has no legal force.
  provider_mode text                not null check (provider_mode in ('live', 'test')),
  created_at    timestamptz         not null default now(),
  primary key (provider, envelope_id)
);

comment on table public.esign_envelopes is
  'One row per e-sign envelope, written at creation: book, signer, wording version and key mode. Service role only, append-only.';

create index if not exists esign_envelopes_product_id_idx on public.esign_envelopes (product_id);
create index if not exists esign_envelopes_signer_id_idx on public.esign_envelopes (signer_id);

drop trigger if exists esign_envelopes_append_only on public.esign_envelopes;
create trigger esign_envelopes_append_only before update or delete on public.esign_envelopes
  for each row execute function private.forbid_mutation();
-- A row trigger does not fire on truncate.
drop trigger if exists esign_envelopes_no_truncate on public.esign_envelopes;
create trigger esign_envelopes_no_truncate before truncate on public.esign_envelopes
  for each statement execute function private.forbid_mutation();

alter table public.esign_envelopes enable row level security;
-- Revoked first, because the project's default privileges give service_role everything.
revoke all on table public.esign_envelopes from public, anon, authenticated, service_role;
grant select, insert on table public.esign_envelopes to service_role;
-- Restrictive, as on the other server-only tables (20261118090100): a permissive policy added later still opens nothing.
drop policy if exists deny_client_esign_envelopes on public.esign_envelopes;
create policy deny_client_esign_envelopes on public.esign_envelopes as restrictive for all to anon, authenticated using (false) with check (false);

-- So the API sees the change at once, as in the other migrations.
notify pgrst, 'reload schema';
