# 0103 — Refunds of one sale add up, whenever they arrive

**Status:** Accepted
**Date:** 2026-12-24

## Context

A full refund ends the buyer's download link. Each Whop refund notice was judged alone, against the sale total stored with the sale.
An audit on 24 December 2026 found three cases where a fully refunded buyer kept the link, confirmed in code:
two partial refunds that together return everything; a refund that arrives before its sale is recorded, which was acknowledged and
not looked at again; and a sale in another currency, where Whop converts the refund to dollars at the refund-day rate, so a full
refund can look smaller than the sale.

## Decision

1. Every settled refund with an id is recorded in `audit_log` (event `SALE_REFUND_PART`), before the sale total is read, also when
   its amount cannot be used. A later notice of the same refund with another amount is kept beside the first; the refund counts once,
   by its clearest notice (the money the processor moved, then any amount, then none; of two alike, the smaller, with equal
   originals the one with the smaller settled amount, and with equal numbers the one not in dollars, so the order in which rows
   are read never matters). Two equally clear notices that name different money, or were settled in different currencies, can prove a full refund with the smaller amount, but never a partial one: the result stays open (rule 4). Two notices
   that name different currencies have no smaller amount, so that refund proves nothing and the result stays open. The same holds when a notice without `original_amount` names a currency that is neither of the two in a clearer notice.
   A sale once marked as refunded in full stays marked, also when a later notice names less or no usable
   amount. That is reported, and the founder sends the file by hand if the refund was not full after all.
   A sale id that two providers share ends no link, also when the sale is already marked: it is reported and a person decides.
2. The refunds of a sale are judged together. Each counts in the buyer's own currency when the provider names it
   (`original_amount` at Whop), else in US dollars, and is compared with the sale total in that same currency. Two currencies are
   never added together, because there is no common rate; one currency must cover its own total.
3. After a sale and its total are stored, and before delivery, refunds already recorded for it are applied. A sale refunded in full
   by then gets the refund mark and no link.
4. A result that stays open is reported, and the link is kept until a person decides. This includes a dollars-only amount below the
   total on a sale in another currency, also when the sale's total in that currency is not known, or when only the refund names
   the other currency because the sale's own was not recorded.
5. A refund that cannot be compared leaves the result open, unless the refunds that can be compared already cover the sale.
6. A refund amount that is negative, not a plain decimal, or finer than thousandths (the precision of the stored total) is treated as
   not given. It then falls under rule 4 or 5; it is never rounded into a full or partial result.

## Consequences / Tradeoffs

- The write order (refund: part, then total; sale: total, then parts) means whichever side runs second sees the other, without a lock.
- A refund that arrives early still raises one report, because at that moment no total exists.
- A provider that sends no refund id keeps the old behaviour: each notice is judged alone. If it arrives before its sale it is
  reported, but not applied later. Accepted: Whop documents an id on every refund.
- Dollars alone that reach the dollar total count as a full refund on a sale in another currency. If the dollar fell since the sale,
  a nearly full refund could pass. Accepted: otherwise a full refund that names only dollars would always need a person.
- While a deploy replaces an older version, the older one can deliver a sale without reading an early refund. Accepted: no live sales
  exist when this ships.
- No migration: the table, its unique key and its event index already exist.

## Sources

- `Refund.amount` and `Refund.original_amount` in the installed `@whop/sdk` type definitions
- `payments/src/link_revocation.ts`, `payments/src/refund_mark.ts`
