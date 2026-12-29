-- A download finds the row of a marked copy by sale id and product, without the provider, so the primary key does not help it.
-- Needs 20261227030000. Built without CONCURRENTLY: the table is empty until marked copies are switched on. Safe to repeat.
create index if not exists sale_artifacts_sale_product_idx on public.sale_artifacts (sale_id, product_id);
