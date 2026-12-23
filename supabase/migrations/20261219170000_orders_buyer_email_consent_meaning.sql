-- Audit H3 (2026-12-19): the checkout email step now shows the delivery promise as plain text and a separate, unticked box for
-- updates. orders.buyer_email_consent records that box. The cutoff is the day PR 184 was deployed, not the day it was written:
-- the old form stayed live until then, and a page opened before the deploy can still post it that day.
-- Comment only: no data or type changes.
comment on column public.orders.buyer_email_consent is
  'Buyer-supplied checkbox from the checkout email step. Orders up to and including the day PR 184 (audit H3, written 2026-12-19) was deployed: one box, ticked by default, covering e-book delivery by email and updates, so true is not an updates opt-in. Later orders: opt-in to updates only, unticked by default; delivery by email is part of the purchase and needs no consent. NULL = no value reached the order (including an unticked box on a rail that cannot carry it); never an opt-in. Recorded, never a trust decision.';
