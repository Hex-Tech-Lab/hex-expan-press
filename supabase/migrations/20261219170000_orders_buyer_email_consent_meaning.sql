-- Audit H3 (2026-12-19): the checkout email step now shows the delivery promise as plain text and a separate, unticked box for
-- updates. orders.buyer_email_consent records that box. Comment only: no data or type changes.
comment on column public.orders.buyer_email_consent is
  'Buyer-supplied checkbox from the checkout email step. Orders before 2026-12-19: one box, ticked by default, covering e-book delivery by email and updates. From 2026-12-19 (audit H3): opt-in to updates only, unticked by default; delivery by email is part of the purchase and needs no consent. NULL = not supplied. Recorded, never a trust decision.';
