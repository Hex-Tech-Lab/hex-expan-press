# 0124 — Unsubscribe by the hash of the address

**Status:** Accepted (founder, 2027-01-02: the link is built before the first such email)
**Date:** 2027-01-02
**Superseded-by:** —

## Context

The checkout's optional box ends with "You can unsubscribe at any time". Nothing but a person with database access could do that. No email
with news or offers has been sent, and no program sends one.

## Decision

1. Every future email with news or offers carries `/books/unsubscribe/{hash}` in its text and in the headers of RFC 2369 and RFC 8058. The
   hash is the one-way hash of the address that the orders hold already. There is no secret in the link, so it never expires and survives
   a change of keys. The worst anybody can do who knows an address is to unsubscribe it.
2. Opening the link only asks. The button, or the button of the mail program, does it, because scanners open every link by themselves.
3. `marketing_optouts` keeps the hash and the time, never the address. It stays when the address is deleted. An address we hold nothing
   about is not stored, and the page gives the same answer.
4. `marketing_recipients()` is the only source of addresses for such emails: the box was ticked with an order, and the person has not
   unsubscribed since. An order without the tick takes nothing back; a later order with the tick counts again.

## Consequences / Tradeoffs

- The program that will send such emails has to use `marketing_recipients()` and `unsubscribeHeaders()`. That is checked when it is built.
- A hash can be matched by somebody who knows the address and has the database. The table therefore has no reader but that function.
- `marketing_consents` from September 2026 stays unused. It needs the address itself, and its rows can never be deleted.

## Alternatives considered

- A signed or encrypted link. It breaks when the key changes, and protects against nothing that matters here.
- A page where the buyer types the address. More work for the buyer, and a place to try out addresses.

## Verification

`web/src/lib/__tests__/marketing-optouts.sql.test.ts` (the real migration), `web/app/books/unsubscribe/[address]/__tests__/route.test.ts`.

## Sources

- RFC 8058 (one-click unsubscribe), RFC 2369 (the header)
- `docs/adr/0092` (private register): how long the address of a buyer is kept
