# 0067 — Per-sale watermark anchor and buyer lookup

**Status:** Accepted (Option A, founder, 2026-11-28)
**Date:** 2026-11-28 (decision made by the founder's "accept option A")
**Supersedes:** none (the current watermark script covers review and contract copies only, not buyer copies)
**Superseded-by:** —

## Context

Every buyer receives the same release file, one hash for everyone. Each sale must also get a
buyer-specific derivative so that a leaked copy can be traced to the sale that produced it.
Nothing in the codebase produces that derivative yet. The existing `scripts/watermark_pdf.py`
stamps review and contract copies, and it is Python. The sale already carries stable
identifiers (`sale_id` on `orders` and `download_events`) and the buyer email consent flag
(`orders.buyer_email_consent`). The founder asked for a composite that ties the copy to the
person who bought it, with a clear way to reach that person.

## Decision

1. **Anchor = the sale.** The watermark and fingerprint carry one opaque per-sale token: the
   `sale_id` (or a derived, non-reversible value of it). The token is generated once per sale
   and stored with the order.
2. **Identity stays server-side.** The buyer's name, email and consent live on the order row.
   The PDF never carries an email address or name in its invisible layer, because an email in
   a file travels with the file and goes stale when the buyer changes address.
3. **Contact channel = the buyer's email, with history.** Every email an order has used is kept in
   an append-only history (email, first seen, last seen). A changed address keeps the previous
   one. Notices and investigations use the latest email, then fall back to earlier ones. Only
   the email is captured today (`payments/src/provider.ts:22`). If a phone number or postal
   address is captured later, it is stored on the order under the same rule and needs its own
   consent review first.
4. **Derivative lifecycle.** The per-sale copy is built once per sale, stored under a key that
   includes the `sale_id`, and reused for every download of that sale. It is never rebuilt
   silently. A rebuild is a logged event.
5. **Three call points, one helper.** The same helper serves: (a) the review copy, (b) the final
   contract copy, (c) each sale. The helper must finish within 120 seconds for a release file;
   the time is measured on the test host before the ADR is accepted.
6. **Settings.** The 120-second budget, the mark text, the page band sizes and the storage
   prefix come from the settings registry, not from constants in the helper.
7. **Unimplemented parts.** The sale-token generation, the order column, and the per-sale
   derivative build are not implemented. This ADR does not ship code.

## Open finding (2026-11-28): the orders table holds a hash, not the email

The test project's `orders` table has `email_hash` and no plain email column (checked with
`information_schema.columns`, test project only). Decision point 3 assumed a plain email
on the order. That assumption is wrong, and the schema hashes the email on purpose.

Options for the contact channel, with recommendation:

| Option | Why | Why not |
| --- | --- | --- |
| **R1. Paddle holds the email; we look it up by transaction id (recommended)** | Paddle is the merchant of record and keeps the buyer record. No new PII store. Keeps the hash design. | Depends on Paddle's record and retention. Needs an API lookup at investigation time. |
| R2. A separate contact table with the plain email and history | Works without Paddle | A new PII store with access and retention duties, against the current hash-only design |

Recommendation R1. Founder ratification needed before Option A is implemented.

**Decision (2026-11-28, R1 chosen):** the contact channel is the Paddle customer record. Plain emails
are held in exactly two places on our side: `public.marketing_consents.email` (opt-in marketing;
0 rows in test) and `auth.users.email` (account holders). Neither links a sale. Orders keep only
`email_hash`. To reach a buyer, read the transaction from Paddle (`transactions.get`), then the
customer (`customers.get`). Verified in the Paddle sandbox on 2026-11-28: transaction
`txn_01m8gwbv1r9rbznavfsmp065cc` is `completed` and returns a customer with an email.
Industry norm: the merchant of record holds the buyer contact; the seller keeps only pseudonymous
keys and minimal data (data minimisation). Email history is kept by Paddle, not by a new store.
Caveat: a buyer who never gave an address to Paddle cannot be reached; that is accepted.

## Consequences / Tradeoffs

- Easier: a leak traces to one sale, and the person is reached through the order record. No
  personal data is embedded in files.
- Harder: the order must be read at investigation time, and the token must survive refunds
  and re-sends. A refund does not erase the trace.
- Accepted cost: one derivative per sale, so storage grows with sales. Kept in R2 under the
  settings-registry prefix, one object per sale.
- Failure mode to watch: a sale created without a token (for example, a webhook retry path).
  Delivery must refuse to send an un-watermarked copy and raise an alert, not fall back to
  the shared file.

## Options considered

| Option | Industry norm | Why | Why not |
| --- | --- | --- | --- |
| **A. Sale token in the file, email history on the order (recommended)** | Forensic per-recipient marking keyed to the order (publishing and e-book DRM practice) | Only email is captured today, so this is the email-only rule. No PII in the file. A changed email keeps its history. | Investigation needs a lookup. If the email is stale, the trace depends on the history. |
| B. Email in the file | Some visible-mark schemes | Readable without a lookup | PII travels with the file. It goes stale on an address change. The file itself becomes personal data. |
| C. Sale token plus phone or postal address | Used where a physical or phone contact is needed | Better reach if the buyer changes email | Neither is captured today (`provider.ts` stores only `buyer_email`). Adding them needs a webhook change and a consent review. Not needed for the email-only rule. |
| D. Auth user id in the file | Account-based platforms | Stable per account | One buyer can hold several accounts. The sale is the unit that matters. |

**Founder rule (2026-11-28):** if only the email is held, the email is the contact. Option A
follows that rule. Option C becomes a separate decision only if a phone number or address is
captured later.

## Sources

- `scripts/watermark_pdf.py` (header: diagonal and perimeter modes, review and contract only)
- `supabase/migrations/20261015120000_download_events.sql` (`sale_id` key)
- `supabase/migrations/20261119120000_orders_buyer_email_consent.sql` (consent flag on orders)
