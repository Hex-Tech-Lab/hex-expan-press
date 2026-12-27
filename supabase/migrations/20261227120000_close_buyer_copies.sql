-- The daily clean-up of buyers' own copies (ADR 0104). The files are in R2, so this function only closes rows and names the files.
-- Needs 20261223210000 (sale_contacts) and 20261227030000 (sale_artifacts).

-- Set once the file of a closed row is certainly gone. Until then the daily run deletes it again.
alter table public.sale_artifacts add column if not exists object_deleted_at timestamptz;
alter table public.sale_artifacts drop constraint if exists sale_artifacts_object_deleted;
alter table public.sale_artifacts add constraint sale_artifacts_object_deleted
  check (object_deleted_at is null or (status = 'purged' and object_key is not null));

create index if not exists sale_artifacts_file_left_idx on public.sale_artifacts (purged_at)
  where status = 'purged' and object_key is not null and object_deleted_at is null;

-- 1. Closes the row of a sale that was refunded in full, or whose contact is gone after the contact time. A missing contact alone is not
--    enough: a young sale without one is a fault, and its buyer is still owed the book.
--    No lock on public.sale_contacts: a contact is written before the row of its copy, so one that lands during the run belongs to a
--    repeated event of a sale past the contact time. It can only cost the copy of a sale whose time is over.
-- 2. Deletes closed rows after the row time, but never one that still names a file: nothing else would find that file.
-- 3. Returns the files to delete, in any order, so that files that cannot be deleted never keep the others waiting. And the sales whose
--    buyer has no book yet: the copy is not made, or it is built and its link could not be sent (last_error).
create or replace function public.close_buyer_copies(
  p_contact_days  integer,
  p_row_days      integer,
  p_alert_minutes integer,
  p_now           timestamptz,
  p_limit         integer
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_closed  integer;
  v_deleted integer;
begin
  if p_now is null or p_contact_days is null or p_row_days is null or p_alert_minutes is null or p_limit is null
     or p_contact_days <= 0 or p_row_days < p_contact_days or p_alert_minutes <= 0 or p_limit <= 0 then
    raise exception 'close_buyer_copies: every value must be above zero, and rows are kept at least as long as contacts';
  end if;

  update public.sale_artifacts sa
  set status = 'purged', purged_at = p_now
  where sa.status <> 'purged'
    and (
      -- The mark that also ends the download link (payments/src/refund_mark.ts).
      exists (select 1 from public.audit_log al where al.idempotency_key = 'SALE_REFUNDED:' || sa.provider || ':' || sa.sale_id)
      or (
        sa.created_at < p_now - interval '86400 seconds' * p_contact_days
        and not exists (select 1 from public.sale_contacts sc where sc.provider = sa.provider and sc.sale_id = sa.sale_id)
      )
    );
  get diagnostics v_closed = row_count;

  delete from public.sale_artifacts sa
  where sa.status = 'purged'
    and sa.created_at < p_now - interval '86400 seconds' * p_row_days
    and (sa.object_key is null or sa.object_deleted_at is not null);
  get diagnostics v_deleted = row_count;

  return jsonb_build_object(
    'closed', v_closed,
    'rows_deleted', v_deleted,
    'files', (
      select coalesce(jsonb_agg(to_jsonb(f)), '[]'::jsonb)
      from (
        select sa.provider, sa.sale_id, sa.object_key, sa.purged_at
        from public.sale_artifacts sa
        where sa.status = 'purged' and sa.object_key is not null and sa.object_deleted_at is null
        order by random()
        limit p_limit
      ) f
    ),
    'unfinished', (
      select coalesce(jsonb_agg(to_jsonb(u) order by u.created_at), '[]'::jsonb)
      from (
        select sa.provider, sa.sale_id, sa.status, sa.last_error, sa.created_at
        from public.sale_artifacts sa
        where sa.status = 'failed' or (sa.status = 'built' and sa.last_error is not null)
          or (sa.status = 'pending' and sa.created_at < p_now - interval '1 minute' * p_alert_minutes)
        order by sa.created_at
        limit p_limit
      ) u
    )
  );
end;
$$;

revoke all on function public.close_buyer_copies(integer, integer, integer, timestamptz, integer) from public, anon, authenticated;
grant execute on function public.close_buyer_copies(integer, integer, integer, timestamptz, integer) to service_role;

notify pgrst, 'reload schema';
