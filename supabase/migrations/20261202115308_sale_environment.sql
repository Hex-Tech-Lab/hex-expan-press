-- Recovered 06 Dec 2026: applied to production (hex-expan-press) as version 20261202115308 without a repo file.
-- Test (wmagphohfsbjolssqctf) applied the same SQL as version 20261202115300; the test history row is to be re-versioned to 20261202115308 so both projects agree.
-- SQL copied from supabase_migrations.schema_migrations.statements on test and production (identical text, 640 characters).

alter table public.orders
  add column if not exists environment text
  check (environment is null or environment in ('sandbox', 'production'));

alter table public.download_events
  add column if not exists environment text
  check (environment is null or environment in ('sandbox', 'production'));

comment on column public.orders.environment is
  'Environment the sale was made in: sandbox (provider test mode) or production (real money). NULL = not recorded.';
comment on column public.download_events.environment is
  'Environment of the sale this link was issued for. A sandbox link is served only where sandbox checkout is allowed.';
