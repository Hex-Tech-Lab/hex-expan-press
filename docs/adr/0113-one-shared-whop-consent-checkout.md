# 0113 — One Whop consent checkout is shared by all buyers of a product

**Status:** Accepted
**Date:** 2026-12-24

## Context

When a buyer ticks the box for updates, the checkout asks Whop to make a checkout configuration that carries the consent. The route is
public and has no login, so anyone could make it create one on every request, use up the Whop quota, and so refuse real buyers
(ultrareview of PR 206, finding 3).

## Decision

1. One configuration per product and rail is shared for `payments.whop_consent_checkout_reuse_ms` (default ten minutes). It carries
   only "consent given" and the product id, nothing about the buyer. Whop describes a checkout configuration as a reusable link.
2. Requests that arrive together share one call. A failure is never kept.

A limit per visitor was the other option. It needs a shared store on the buyer's path, can refuse several real buyers behind one
address, and still lets many addresses use up the quota.

## Consequences / Tradeoffs

- `buyer_email_consent` says that the checkout link was opened with the box ticked. Whop copies the configuration's metadata to every
  payment made through the link, so a person who was sent the link pays with the same mark. That was already so with one configuration
  per request, because its link could be passed on too. The mark is therefore not proof that this buyer agreed. Before the first
  mailing to it, the buyer confirms by email (double opt-in). The first mailing work must build that.
- The record is kept per server process, so several processes each make their own. That stays far below one per request.
- A change to the plan's redirect or payment settings at Whop reaches consenting buyers after at most the reuse time.
- While Whop fails, each request still tries once.

## Sources

- The `checkoutConfigurations` descriptions in the installed `@whop/sdk` type definitions ("reusable checkout link")
- `web/app/api/billing/checkout/consent-checkout-reuse.ts`
