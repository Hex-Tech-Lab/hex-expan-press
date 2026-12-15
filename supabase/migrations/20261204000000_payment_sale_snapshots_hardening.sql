-- Migration: 20261204000000_payment_sale_snapshots_hardening.sql
-- Description: close client-role access to public.payment_sale_snapshots. The table was created with default schema
-- privileges, so anon and authenticated kept INSERT/UPDATE/DELETE/TRUNCATE/REFERENCES/TRIGGER grants, and the policy
-- applied to every role. This revokes the client grants, the same as 20261111152756 does for the other public tables,
-- and restricts the service-role policy to service_role. Only the server reads and writes snapshots.
-- Rollback (drop the hardened policy first; it has the same name, so the create below fails while it exists):
--   drop policy if exists "service_role full access on payment_sale_snapshots" on public.payment_sale_snapshots;
--   create policy "service_role full access on payment_sale_snapshots" on public.payment_sale_snapshots
--   for all using (auth.role() = 'service_role' or current_user = 'service_role')
--   with check (auth.role() = 'service_role' or current_user = 'service_role');
--   grant all on public.payment_sale_snapshots to anon, authenticated;  -- (not recommended)

revoke all on public.payment_sale_snapshots from anon, authenticated;

drop policy if exists "service_role full access on payment_sale_snapshots" on public.payment_sale_snapshots;

create policy "service_role full access on payment_sale_snapshots"
  on public.payment_sale_snapshots
  for all
  to service_role
  using (true)
  with check (true);

-- PostgREST serves this table: reload its schema cache now. Supabase projects also run the pgrst_ddl_watch event trigger
-- (seen on the test project), which does the same; this line keeps the migration correct where it is absent (cubic P1, PR 170).
notify pgrst, 'reload schema';
