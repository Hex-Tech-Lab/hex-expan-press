# Payment environment switches: spec and completion criteria

**Status:** Draft for founder review (2026-12-09). Critical path to KYC. Replaces the runtime inference in `isNonProductionRuntime()` and the Whop live guard in `whop.adapter.ts`.

## 1. Problem

Three different things decide whether a payment may book, and they are not in one place:

1. **Provider enabled:** `providers.json` `enabled` AND the routing switch in `payments/config/routing.ts` must both be on (`payments/src/settings_registry.ts`). A `false` in either keeps the provider off, and so does an absent `providers.json` entry. A missing `providers.json` turns every provider off in every environment (amended 2026-12-12). This one is explicit.
2. **Sandbox allowed:** inferred from the runtime. `isNonProductionRuntime()` returns true for `VERCEL_ENV=preview`, so a preview can book sandbox sales. A preview's database settings are not checked. This is the gap that let the side agent's concern stand: nothing proves a preview writes to a test database.
3. **Live allowed:** a code guard in `whop.adapter.ts` (`provider_mode live refused until launch`). It is not a setting, so it cannot be changed or audited without a code change.

Result: the state cannot be read in one place, and a preview deployment is trusted by its name, not by its database.

## 2. Industry norm

- Payment providers separate test and live by explicit mode and explicit credentials, never by hostname.
- Feature flags default to off, and each environment sets its own value.
- A sandbox database check is an identity check: the booking code proves which database it is writing to, and refuses when the answer is not the registered one. This is fail-closed.

## 3. Decision

Three explicit registry switches, all default **off**, plus one identity check.

| # | Switch | Default | On in | Meaning |
|---|---|---|---|---|
| S1 | `providers.<name>.enabled` | off | the rails being offered | Rail offered and processed. Already exists. |
| S2 | `payments.sandbox_checkout_enabled` (existing flag, reused; not a new switch) | off | sandbox environment only | Sandbox sales may book. |
| S3 | `payments.live_booking_enabled` | off | nowhere until launch | Live sales may book. Launch decision, founder only. |
| I1 | `payments.sandbox_database_ref` (registry) | none | sandbox environment | Sandbox booking requires `SUPABASE_URL`'s project ref to equal this value. Empty or mismatched: refuse. |

How values reach each environment: an env var wins when set, because Vercel sets env per environment. Otherwise the `global.json` value, which production does not deploy. Otherwise off. The env names are `PAYMENTS_SANDBOX_CHECKOUT_ENABLED` (S2), `PAYMENTS_LIVE_BOOKING_ENABLED` (S3) and `PAYMENTS_SANDBOX_DATABASE_REF` (I1), defined as `BOOKING_ENV_VARS` in `payments/src/settings_registry.ts`. A boolean env must be exactly `true` or `false`; any other value is off and is logged. The inline defaults are all off. A missing value is off. Nothing is inferred from `VERCEL_ENV`, `NODE_ENV` or the host name.

Production guard (added during the build, a refusal only, never a grant): a sandbox sale is refused when `VERCEL_ENV=production`, or when `NODE_ENV=production` with `VERCEL_ENV` unset (`isProductionDeployment()`). It can only block a booking, so it cannot open one. It keeps the old protection that the switch design had dropped, and it is a decision the founder can reverse.

Rules, in order, for booking a sale:

1. Rail enabled (S1). If not, the switched-off path applies (ADR 0062 item 6).
2. Mode `sandbox`: S2 must be on, and I1 must match the project ref. Otherwise refuse.
3. Mode `live`: S3 must be on. Otherwise refuse. (S3 stays off until launch.)
4. Mode missing or unknown: refuse (fail closed, as now).

Refusal codes: a refused sale is a 500 Internal Server Error while the switch state is wrong (so the provider retries after the fix), and a 422 Unprocessable Entity only for a sale that is valid but not bookable. Both are recorded (C5).

## 4. Matrix (tests must cover every row)

| S2 sandbox | I1 matches | S3 live | Mode of sale | Result |
|---|---|---|---|---|
| off | any | off | sandbox | refuse |
| on | no | off | sandbox | refuse |
| on | yes | off | sandbox | book |
| off | any | on | live | refuse (as first written; amended, see note below) |
| on | any | on | live | book (S3 on is a launch act) |

Decision on row 4 (2026-12-09, chairman verdict over 13 council lenses, founder to confirm before launch): live needs S3 only. Rule 3 is kept; row 4 is amended as follows. As first written, row 4 refuses a live sale when S2 is off and S3 is on. That contradicts rule 3 in section 3 (live needs S3 only) and would force S2 on in production to book live sales, which breaks S2's own meaning (sandbox only). The build follows rule 3: live books when S3 is on, whatever S2 says. The test `payments/test/booking_switches.test.ts` pins this as row 4 (amended).
| any | any | off | live | refuse |
| any | any | any | missing | refuse |

Preview deployments: S2 is off in Production. Preview sets S2 on only after its Supabase URL is set to the sandbox project and I1 matches. Until then a preview refuses sandbox sales. That makes the earlier question answerable in code, not by hope.

## 5. Where the change lands

- `payments/src/settings_registry.ts`: add S2, S3, I1 to the `payments` section, defaults off or empty. Add the ref-match helper (parse the project ref from `SUPABASE_URL`).
- `payments/src/settings_registry.ts`: replace `isNonProductionRuntime()` for booking decisions with the rule above. Keep `isMoneyPath()` (it guards durable writes, a different concern).
- Architecture (amended 2026-12-10 after the audit): the booking rule is enforced ONCE, in the shared billing engine, `src/use_cases/billing/process_billing_webhook.ts` (the booking gate, next to the F-09 mode gate). Every provider (Whop, Paddle, Creem, and any future rail) passes this one seam, and a closed switch throws `BOOKING_SWITCH_OFF`, a plain 500 so the provider retries. Adapters only state the provider mode of the sale; they do not decide booking. An earlier draft put the check in `whop.adapter.ts` alone; that left Paddle and Creem open and was removed.
- Checkout (`web/app/api/billing/checkout/route.ts`) applies the same rule before any buyer is charged: it resolves the switches once and calls `bookingAllowed()` from `settings_registry.ts`, and `sandboxRefusalCause()` names the condition that refused. A refused live or sandbox product is reported to Sentry.
- `web/app/api/billing/checkout/checkout-helpers.ts`: `sandboxAllowed()` applies the same rule to a sandbox checkout URL (it is the checkout half of the same decision).
- Tests: one matrix test per row of section 4, and a test that a preview with no sandbox ref refuses a sandbox sale.

## 6. Out of scope (recorded, not dropped)

- Changing S3 at launch. A founder decision, with its own spec.
- Live database identity check (option C, approved in principle 2026-12-10): live booking also requires the live project ref to match a registered live ref, the mirror of I1. Launch-wave action; the founder confirms the live ref before the first live sale. Not built now, so live stays a single switch (option A) until then.
- A separate sandbox Supabase project. Needed for I1 to match on a real sandbox. The free plan allows two projects (memory note), so this costs nothing, but it is a setup step for the founder or for me with the Supabase dashboard. Tracked as a KYC-path action.

## 7. Definition of done

- Every row of section 4 has a passing test.
- `isNonProductionRuntime()` is no longer used to decide booking.
- The shared booking gate in the billing engine reads S3 and S2 with I1, for every provider; no adapter holds its own copy.
- Production has S2 off and S3 off, confirmed by a read of the resolved registry.
- Preview has S2 off until its sandbox ref is set.
