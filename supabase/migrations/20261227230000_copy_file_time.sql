-- The file of a buyer's own copy has its own time (watermark.file_retention_days). Until now it went with the buyer's email address,
-- which is kept longer from now on (ADR 0092, amendment 3).
-- Needs 20261227120000. Same function, same answer, with one rule changed: a row is closed when its sale is older than p_contact_days,
-- whether or not the contact is still there. The parameter keeps its old name, so that the code before and after this change can call it.
-- Until this is applied, a file stays as long as the contact.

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
    raise exception 'close_buyer_copies: every value must be above zero, and rows are kept at least as long as files';
  end if;

  update public.sale_artifacts sa
  set status = 'purged', purged_at = p_now
  where sa.status <> 'purged'
    and (
      -- The mark that also ends the download link (payments/src/refund_mark.ts).
      exists (select 1 from public.audit_log al where al.idempotency_key = 'SALE_REFUNDED:' || sa.provider || ':' || sa.sale_id)
      or sa.created_at < p_now - interval '86400 seconds' * p_contact_days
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
