-- Migration: 20261203214940_product_authority_revoke_select.sql
-- Description: remove the client-role SELECT grant on the product_authority view. The view is an aggregate of product
-- consent state (given consent counts and agreement_signed_at); no application code reads it with the public API key.
-- Client-role writes were revoked by the separate migration 20261204010000_product_authority_revoke_client_writes.sql.
-- This file does not depend on that revoke; the two are independent grant changes on the same view.
-- Rollback: grant select on public.product_authority to anon, authenticated;  -- (not recommended)

-- Applied to test (wmagphohfsbjolssqctf) and production (hywqftbcjhfjegypzpzd) under the same version.
revoke select on public.product_authority from anon, authenticated;
