// Test-world routing for checkout. Production routes only the single primary in payments/config/routing.ts (Whop in phase 1),
// and offers only the providers that config switches on. Suites that model another provider's checkout behaviour (paddle
// overlay and user_email, creem metadata, polar reference ids) need that provider routed, so they call routeTestProvider()
// or set testRouting.provider inside a case. While a provider is set, it is the single primary and is switched on, in the
// routing config and in the registry's switch lookup. The tracked production config file is never edited, and the override
// ends with the case.
//
// Wiring, in each suite: vi.mock(payments/config/routing.ts) returns testRoutingConfig(actual). The registry lookup is
// overridden with testRouting.provider as well. In the pairwise suite only whop, paddle and creem are routable
// (ROUTABLE_IN_TEST_WORLD in billing_consent_checkout.pairwise.test.ts). The PICT model
// (docs/testing/pairwise/billing_consent_checkout.model.txt) lists all six providers. route.test.ts routes polar through
// registryOverride, so this set describes the pairwise suite only.
import { afterEach, beforeEach } from "vitest";

export const testRouting: { provider: string | null; kycPassed: boolean | null } = { provider: null, kycPassed: null };

export function routeTestProvider(provider: string): void {
  beforeEach(() => {
    testRouting.provider = provider;
  });
  afterEach(() => {
    testRouting.provider = null;
    testRouting.kycPassed = null;
  });
}

interface RoutingExports {
  PAYMENT_ROUTING: { mode: string; single: { primary: string; fallback: string | null }; kyc_passed: Record<string, boolean> };
  PAYMENT_PROVIDER_SWITCHES: Record<string, { enabled: boolean }>;
  PHASE1_PROVIDERS: readonly string[];
}

// The routing config exports, with the test provider (when one is set) as the single primary, switched on, and listed as phase 1.
// Read live through getters, so each call to checkout sees the provider set for that case.
export function testRoutingConfig<T extends RoutingExports>(actual: T): T {
  return {
    ...actual,
    get PAYMENT_ROUTING() {
      const p = testRouting.provider;
      if (p === null) return actual.PAYMENT_ROUTING;
      return {
        ...actual.PAYMENT_ROUTING,
        mode: "single",
        single: { primary: p, fallback: null },
        kyc_passed: {
          ...actual.PAYMENT_ROUTING.kyc_passed,
          [p]: testRouting.kycPassed ?? true,
        },
      };
    },
    get PAYMENT_PROVIDER_SWITCHES() {
      const p = testRouting.provider;
      if (p === null) return actual.PAYMENT_PROVIDER_SWITCHES;
      return { ...actual.PAYMENT_PROVIDER_SWITCHES, [p]: { enabled: true } };
    },
    get PHASE1_PROVIDERS() {
      const p = testRouting.provider;
      if (p === null || actual.PHASE1_PROVIDERS.includes(p)) return actual.PHASE1_PROVIDERS;
      return [...actual.PHASE1_PROVIDERS, p];
    },
  } as T;
}
