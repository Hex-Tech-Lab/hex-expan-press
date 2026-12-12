# PR 2 (feat/checkout-buyer-params) deploy preconditions

Recorded 2026-12-12 (Cairo time). Owner: founder. Status: open until the founder confirms each item.

## The precondition

EXPAN_SETTINGS_PROVIDERS (Production and Preview) and data/settings/providers.json must carry payments.whop.enabled=true before this merges, or Whop checkout is OFF.

## Why

A provider is ON only when its providers.json entry exists and says enabled true, and payments/config/routing.ts also switches it on (commits e84360b5 and c3af8d72, payments/src/settings_registry.ts applyLaunchSwitches). An absent entry is OFF, reported to Sentry as entry_absent.

The local data/settings/providers.json (gitignored, founder-owned) has no whop entry. Outside production, with that file present, Whop resolves to OFF. Tested in payments/test/providers_loader.test.ts, describe "deploy precondition: what Whop resolves to for each providers.json state".

| providers.json state | Environment | Whop resolves to | Fault |
|---|---|---|---|
| Present, whop entry enabled true | any | ON (routing on) | none |
| Present, no whop entry (local shape) | outside production (Preview, local) | OFF | entry_absent, warning |
| Missing | outside production (catalogue path) | ON (catalogue and routing) | file_missing, warning |
| Missing | production | OFF (all providers) | file_missing, error |
| Present, whop enabled false | any | OFF | switch_disagrees, error |

## What the founder must do (not done by the agent)

1. Production: confirm EXPAN_SETTINGS_PROVIDERS (Vercel Production) contains payments.whop.enabled true. The value is marked sensitive, so the agent cannot read it.
2. Preview: set EXPAN_SETTINGS_PROVIDERS (Vercel Preview) to a providers document that contains payments.whop.enabled true, or Whop checkout on Preview is OFF.
3. Local: add a whop entry with enabled true to data/settings/providers.json, or accept that Whop is OFF locally and in any run that uses that file.

No value is written by this document. Settings values are set by the founder.

## Repo checks that rely on Whop being ON

- scripts/whop-sandbox-setup.ts reads paymentProviderSetting("whop")?.sale_event. That returns the entry even when it is OFF, so the setup script still runs with Whop OFF.
- web/e2e: no Whop reference (rg for whop in web/e2e returns no matches).

## Sources

- payments/src/settings_registry.ts (applyLaunchSwitches, loadPaymentProviders)
- payments/test/providers_loader.test.ts
- docs/adr/0062-payment-rail-launch-switch.md (amended 2026-12-12)
- docs/specs/payment-routing-phase1.md (amended 2026-12-12)
