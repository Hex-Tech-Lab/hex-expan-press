-- Polar sandbox/production split (2026-12-02). Records the environment a sale was made in, and stamps each buyer download
-- link with it, so a sandbox link is never served by a production deployment. NULL = not recorded (rows written before
-- this migration). Additive and nullable: existing rows and existing writers are unaffected.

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
