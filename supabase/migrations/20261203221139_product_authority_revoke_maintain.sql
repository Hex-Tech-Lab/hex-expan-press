-- Migration: 20261203221139_product_authority_revoke_maintain.sql
-- Description: remove the MAINTAIN privilege that the anon and authenticated roles still held on the product_authority
-- view. MAINTAIN covers VACUUM, ANALYZE, CLUSTER, REFRESH MATERIALIZED VIEW, REINDEX and LOCK TABLE (PostgreSQL 17 docs). It gives no row access, but no client role needs it.
-- Same class as the SELECT revoke (20261203214940) and the write revoke (20261204010000).
-- Rollback: grant maintain on public.product_authority to anon, authenticated;  -- (not recommended)

-- Applied to test (wmagphohfsbjolssqctf) and production (hywqftbcjhfjegypzpzd). Test's history row was aligned to production's version.
revoke maintain on public.product_authority from anon, authenticated;
