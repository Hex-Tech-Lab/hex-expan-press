-- Migration: 20261204010000_product_authority_revoke_client_writes.sql
-- Description: remove client-role write privileges on public.product_authority. Row-level security is off on this table
-- and it has no policies, so the anon and authenticated roles could insert, update, delete and truncate any row through
-- the public API key. No application code reads or writes this table directly; only migrations reference it. This is the
-- same grant revocation as 20261111152756 applied to the other public tables. SELECT is left unchanged.
-- Rollback: grant insert, update, delete, truncate, references, trigger on public.product_authority to anon, authenticated;  -- (not recommended)

revoke insert, update, delete, truncate, references, trigger on public.product_authority from anon, authenticated;
