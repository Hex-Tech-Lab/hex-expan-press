-- The launch gate also checks the address of the release file (ADR 0063 amendment 2). Until now a live book could get another
-- release_path without a check, and a book could go live with an address that does not hold its approved SHA-256.
-- Replaces enforce_launch_gate from 20261011000000: the same function with the address rule. No row is changed. A book that is already
-- live is checked at its next change of mode, hash, address or owner.
-- To undo: run 20261011000000_launch_gate_rechecks_live_changes.sql again.

create or replace function public.enforce_launch_gate()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_reason text;
  v_kind text;
begin
  -- Gate: going live (INSERT ... 'live' included; OLD is unset on insert), or
  -- staying live while the release hash, its address or the owning creator changes.
  if new.checkout_mode = 'live' and (
       tg_op = 'INSERT'
       or old.checkout_mode is distinct from 'live'
       or old.release_sha256 is distinct from new.release_sha256
       or old.release_path is distinct from new.release_path
       or old.creator_id is distinct from new.creator_id
     ) then
    -- MVCC guard (CodeRabbit + Cubic P1, 2026-10-09): under REPEATABLE READ or
    -- SERIALIZABLE the snapshot is fixed at the first statement, before the
    -- advisory-lock wait below. launch_block_reason would then read consents
    -- that a concurrent refusal superseded after the snapshot, and the gate
    -- could pass on a stale C2. Refuse instead of checking a stale snapshot.
    if current_setting('transaction_isolation') <> 'read committed' then
      raise exception 'launch gate requires READ COMMITTED; retry for product %', new.id
        using errcode = 'serialization_failure';
    end if;
    -- Serialize with submit_consent (same per-(product, kind) advisory lock,
    -- 20261004000900): a refusal cannot commit between this check and the
    -- write. Fixed kind order; submit_consent takes one lock, so no cycle.
    foreach v_kind in array array['C1_data_accuracy', 'C2_release_approval', 'C3_revenue_split'] loop
      perform pg_advisory_xact_lock(hashtextextended(new.id::text || ':' || v_kind, 0));
    end loop;
    v_reason := public.launch_block_reason(new.id, new.creator_id, new.release_sha256);
    if v_reason is not null then
      raise exception 'launch blocked for product %: %', new.id, v_reason
        using errcode = 'check_violation';
    end if;
    -- ADR 0063 amendment 2: the address holds the approved SHA-256 as the folder of the file, as releaseKeyFingerprint
    -- (payments/src/release_key.ts) reads it. launch_block_reason has checked that release_sha256 is 64 hex digits.
    if coalesce(new.release_path, '') !~ ('(^|/)' || lower(btrim(new.release_sha256)) || '/[^/]+$')
       or new.release_path ~ '(^|/)\.\.?(/|$)|^/|//|(^|/) | (/|$)|[^A-Za-z0-9_./ -]' then
      raise exception 'launch blocked for product %: the address of the release file does not hold its approved SHA-256, or has a part or character that is not allowed', new.id
        using errcode = 'check_violation';
    end if;
    -- Actor: inside SECURITY DEFINER current_user is the function owner, so
    -- record the effective session role (e.g. service_role under PostgREST)
    -- and the login role.
    insert into public.audit_launch_events (product_id, release_sha256, launched_at, launched_by)
    values (
      new.id,
      lower(btrim(new.release_sha256)),
      clock_timestamp(), -- after the lock wait, not transaction start
      coalesce(nullif(current_setting('role', true), 'none'), session_user::text) || ' (session ' || session_user::text || ')'
    );
  end if;
  return new;
end;
$$;

drop trigger if exists products_launch_gate on public.products;
create trigger products_launch_gate
  before insert or update of checkout_mode, release_sha256, release_path, creator_id on public.products
  for each row execute function public.enforce_launch_gate();

revoke all on function public.enforce_launch_gate() from public, anon, authenticated;
