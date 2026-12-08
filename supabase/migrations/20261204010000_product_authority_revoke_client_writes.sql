-- Migration: 20261204010000_product_authority_revoke_client_writes.sql
-- Description: remove client-role write privileges on public.product_authority. This object is a VIEW, not a table
-- (security_invoker over products and consents, defined in 20261103134245 and redefined in 20261118090000). The table-only revoke in 20261111152756
-- did not cover it, so the anon and authenticated roles kept their default grants. The view is not auto-updatable and
-- cannot be truncated, so a client write could not reach the base tables, but the grant was still a gap. No
-- application code reads or writes this view; only migrations reference it. SELECT is left unchanged.
-- Rollback: grant insert, update, delete, truncate, references, trigger on public.product_authority to anon, authenticated;  -- (not recommended)

revoke insert, update, delete, truncate, references, trigger on public.product_authority from anon, authenticated;
