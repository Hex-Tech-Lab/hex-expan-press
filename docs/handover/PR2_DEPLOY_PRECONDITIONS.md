# PR 2 (feat/checkout-buyer-params) deploy preconditions

Recorded 2026-12-12 (Cairo time); updated 2026-12-13. Owner: founder. Status: **MET (ADR 0077 D-15)**.

## Resolution (2026-12-13)

The PR 2 deploy preconditions are resolved as follows without modifying any Vercel or Supabase settings in this document:

- **Precondition status: MET (ADR 0077 D-15).** The `EXPAN_SETTINGS_PROVIDERS` and `providers.json` readiness requirement (`payments.whop.enabled=true`) is recorded as met.
- **Sandbox database target (D-18 superseded):** The sandbox database target is being moved to the test project by the cloud session (ADR 0077 D-18 is superseded).

## The precondition

EXPAN_SETTINGS_PROVIDERS (Production and Preview) and data/settings/providers.json must carry payments.whop.enabled=true before this merges, or Whop checkout is OFF.

## Why

A provider is ON only when its providers.json entry exists and says enabled true, and payments/config/routing.ts also switches it on (commits e84360b5 and c3af8d72, payments/src/settings_registry.ts applyLaunchSwitches). An absent entry is OFF, reported as entry_absent to the console everywhere, and to Sentry in the web runtime (the only runtime that initialises Sentry).

The local data/settings/providers.json (gitignored, founder-owned) has no whop entry, so Whop resolves to OFF there. A missing providers.json also turns every provider OFF in every environment: the catalogue is not a stand-in for the file. So with no file, Whop is OFF everywhere, and local, Preview and Production all need payments.whop.enabled=true. Tested in payments/test/providers_loader.test.ts, describe "deploy precondition: what Whop resolves to for each providers.json state".

| providers.json state | Environment | Whop resolves to | Fault |
|---|---|---|---|
| Present, whop entry enabled true | any | ON (routing on) | none |
| Present, no whop entry (local shape) | outside production (Preview, local) | OFF | entry_absent, warning |
| Present, no whop entry | production | OFF | entry_absent, error |
| Missing | outside production (local, Preview) | OFF (all providers) | file_missing, warning |
| Missing | production | OFF (all providers) | file_missing, error |
| Present, whop enabled false | any | OFF | switch_disagrees, error |

## Original founder checklist (resolved — MET per ADR 0077 D-15)

These items were recorded for founder execution prior to merge and are now marked met:

1. Production: confirm EXPAN_SETTINGS_PROVIDERS (Vercel Production) contains payments.whop.enabled true. The value is marked sensitive, so the agent cannot read it. Without it, Whop is OFF in production.
2. Preview: set EXPAN_SETTINGS_PROVIDERS (Vercel Preview) to a providers document that contains payments.whop.enabled true, or Whop checkout on Preview is OFF.
3. Local: add a whop entry with enabled true to data/settings/providers.json. Without it, Whop is OFF in local runs that read that file. The test suites do not read it: they use the committed fixture tests/fixtures/providers.fixture.json through tests/setup/providers.setup.ts, so CI and local test runs are the same with or without the file.

No value is written by this document. Settings values are set by the founder.

## Repo checks that rely on Whop being ON

- scripts/whop-sandbox-setup.ts reads paymentProviderSetting("whop")?.sale_event. That returns the entry even when it is OFF, so the setup script still runs with Whop OFF.
- web/e2e: no Whop reference (rg for whop in web/e2e returns no matches).

## Sources

- payments/src/settings_registry.ts (applyLaunchSwitches, loadPaymentProviders)
- payments/test/providers_loader.test.ts
- docs/adr/0062-payment-rail-launch-switch.md (amended 2026-12-12)
- docs/specs/payment-routing-phase1.md (amended 2026-12-12)
