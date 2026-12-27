-- One buyer's own copy of a book, per sale (ADR 0104). The webhook writes the row while the sale is booked, a queued job makes the copy.
-- The row pins the file that was bought: the job never reads the product again, which can have a new release by then.
-- No buyer name or email. Provider and sale id lead to the buyer through the payment provider, so this is personal data under a pseudonym.

create table if not exists public.sale_artifacts (
  provider        text        not null check (length(btrim(provider)) >= 1),
  sale_id         text        not null check (length(btrim(sale_id)) >= 1),
  product_id      uuid        not null references public.products(id),
  -- What was bought, at the time of the sale.
  release_path    text        not null check (length(btrim(release_path)) >= 1),
  release_sha256  text        not null check (release_sha256 ~ '^[0-9a-f]{64}$'),
  -- pending: the job still has to make the copy. failed: it cannot be made without an operator. built: stored and read back. purged: deleted.
  status          text        not null default 'pending' check (status in ('pending', 'failed', 'built', 'purged')),
  attempts        integer     not null default 0 check (attempts >= 0),
  -- A short code such as "wrong_sha", never a message: a message could hold a signed address.
  last_error      text        check (last_error ~ '^[a-z][a-z0-9_]{0,63}$'),
  -- The mark. Unique, so that a code found in a leaked file names one sale.
  code            text        unique check (code ~ '^[0-9a-f]{64}$'),
  key_version     integer     check (key_version >= 1),
  placement_pages integer[]   check (cardinality(placement_pages) >= 3 and 1 <= all (placement_pages) and array_position(placement_pages, null) is null),
  -- Written before the object is stored, so that a copy whose job stopped halfway is still found by the purge.
  object_key      text        check (length(btrim(object_key)) >= 1),
  copy_sha256     text        check (copy_sha256 ~ '^[0-9a-f]{64}$'),
  copy_bytes      bigint      check (copy_bytes > 0),
  tier            text        check (tier in ('r2')),
  created_at      timestamptz not null default now(),
  built_at        timestamptz,
  purged_at       timestamptz,
  primary key (provider, sale_id),
  -- num_nulls, because a check that comes out as null would pass.
  constraint sale_artifacts_mark_complete check (num_nulls(code, key_version, placement_pages, object_key, copy_sha256, copy_bytes, tier) in (0, 7)),
  constraint sale_artifacts_built_complete check (status <> 'built' or (code is not null and built_at is not null)),
  constraint sale_artifacts_failed_says_why check (status <> 'failed' or last_error is not null),
  constraint sale_artifacts_purged_at check ((status = 'purged') = (purged_at is not null))
);

comment on table public.sale_artifacts is
  'The buyer''s own marked copy of a book, one row per sale (ADR 0104). Service role only. Holds no name and no email.';

-- The daily check asks for rows that are not finished.
create index if not exists sale_artifacts_open_idx on public.sale_artifacts (created_at) where status in ('pending', 'failed');

alter table public.sale_artifacts enable row level security;
revoke all on table public.sale_artifacts from public, anon, authenticated, service_role;
grant select, insert, update, delete on table public.sale_artifacts to service_role;
-- Restrictive, as on the other server-only tables (20261118090100): a permissive policy added later still opens nothing.
drop policy if exists deny_client_sale_artifacts on public.sale_artifacts;
create policy deny_client_sale_artifacts on public.sale_artifacts as restrictive for all to anon, authenticated using (false) with check (false);

-- What was sold and what the mark says never change. A changed row would send a buyer another book, or name another buyer for a leaked copy.
create or replace function public.sale_artifacts_keep_facts()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if (new.provider, new.sale_id, new.product_id, new.release_path, new.release_sha256, new.created_at)
     is distinct from (old.provider, old.sale_id, old.product_id, old.release_path, old.release_sha256, old.created_at) then
    raise exception 'sale_artifacts: what was sold cannot be changed';
  end if;
  if old.status in ('built', 'purged')
     and (new.code, new.key_version, new.placement_pages, new.object_key, new.copy_sha256, new.copy_bytes, new.built_at)
     is distinct from (old.code, old.key_version, old.placement_pages, old.object_key, old.copy_sha256, old.copy_bytes, old.built_at) then
    raise exception 'sale_artifacts: a finished copy cannot be changed';
  end if;
  -- The row is the only thing that knows the object. The job deletes the object first, then clears the mark, then writes the next one.
  if old.object_key is not null and new.object_key is not null
     and (new.code, new.key_version, new.placement_pages, new.object_key, new.copy_sha256, new.copy_bytes, new.tier)
     is distinct from (old.code, old.key_version, old.placement_pages, old.object_key, old.copy_sha256, old.copy_bytes, old.tier) then
    raise exception 'sale_artifacts: a mark is cleared before another one is written';
  end if;
  if (old.status = 'built' and new.status not in ('built', 'purged')) or (old.status = 'purged' and new.status <> 'purged') then
    raise exception 'sale_artifacts: % cannot become %', old.status, new.status;
  end if;
  return new;
end;
$$;
revoke all on function public.sale_artifacts_keep_facts() from public, anon, authenticated;
drop trigger if exists sale_artifacts_keep_facts on public.sale_artifacts;
create trigger sale_artifacts_keep_facts before update on public.sale_artifacts for each row execute function public.sale_artifacts_keep_facts();

-- The link says itself whether a buyer's copy is due, so that a missing sale_artifacts row is a fault and never the unmarked file.
-- Null: a link from before this column. No link was sold with a mark before it, so those serve the shared file.
alter table public.download_events add column if not exists copy_required boolean;
comment on column public.download_events.copy_required is
  'True: this link serves only the buyer''s own copy (sale_artifacts). False or null: the shared release file.';

notify pgrst, 'reload schema';
