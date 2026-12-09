# Payment environment switches: spec and completion criteria

**Status:** Draft for founder review (2026-12-09). Critical path to KYC. Replaces the runtime inference in `isNonProductionRuntime()` and the Whop live guard in `whop.adapter.ts`.

## 1. Problem

Three different things decide whether a payment may book, and they are not in one place:

1. **Provider enabled:** `providers.json` `enabled` or the inline default (`payments/src/settings_registry.ts`). This one is explicit.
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
| S2 | `payments.sandbox_booking_enabled` | off | sandbox environment only | Sandbox sales may book. |
| S3 | `payments.live_booking_enabled` | off | nowhere until launch | Live sales may book. Launch decision, founder only. |
| I1 | `payments.sandbox_database_ref` (registry) | none | sandbox environment | Sandbox booking requires `SUPABASE_URL`'s project ref to equal this value. Empty or mismatched: refuse. |

How values reach each environment: the registry reads per-environment values, so Production and Preview can hold different switch values. The inline defaults are all off. A missing value is off. Nothing is inferred from `VERCEL_ENV`, `NODE_ENV` or the host name.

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
| off | any | on | live | refuse |
| on | any | on | live | book (S3 on is a launch act) |
| any | any | off | live | refuse |
| any | any | any | missing | refuse |

Preview deployments: S2 is off in Production. Preview sets S2 on only after its Supabase URL is set to the sandbox project and I1 matches. Until then a preview refuses sandbox sales. That makes the earlier question answerable in code, not by hope.

## 5. Where the change lands

- `payments/src/settings_registry.ts`: add S2, S3, I1 to the `payments` section, defaults off or empty. Add the ref-match helper (parse the project ref from `SUPABASE_URL`).
- `payments/src/settings_registry.ts`: replace `isNonProductionRuntime()` for booking decisions with the rule above. Keep `isMoneyPath()` (it guards durable writes, a different concern).
- `src/adapters/payments/whop.adapter.ts`: replace the `provider_mode live` guard and the `isNonProductionRuntime` check with the rule in section 3.
- `web/app/api/billing/checkout/route.ts`: `sandboxAllowed()` uses the same rule (it is the checkout half of the same decision).
- Tests: one matrix test per row of section 4, and a test that a preview with no sandbox ref refuses a sandbox sale.

## 6. Out of scope (recorded, not dropped)

- Changing S3 at launch. A founder decision, with its own spec.
- A separate sandbox Supabase project. Needed for I1 to match on a real sandbox. The free plan allows two projects (memory note), so this costs nothing, but it is a setup step for the founder or for me with the Supabase dashboard. Tracked as a KYC-path action.

## 7. Definition of done

- Every row of section 4 has a passing test.
- `isNonProductionRuntime()` is no longer used to decide booking.
- The Whop live guard reads S3, not code.
- Production has S2 off and S3 off, confirmed by a read of the resolved registry.
- Preview has S2 off until its sandbox ref is set.
