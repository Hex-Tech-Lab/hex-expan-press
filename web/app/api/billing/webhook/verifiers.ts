import { PolarAdapter } from "../../../../../src/adapters/payments/polar.adapter";
import { PaddleAdapter } from "../../../../../src/adapters/payments/paddle.adapter";
import { CreemAdapter } from "../../../../../src/adapters/payments/creem.adapter";
import { WhopAdapter } from "../../../../../src/adapters/payments/whop.adapter";
import { LegacyPaymentAdapterWrapper } from "../../../../../src/adapters/payments/legacy.adapter";
import type { PaymentProviderPort } from "../../../../../src/domain/payments/payments.port";
import { fastspringProvider } from "../../../../../payments/src/providers/fastspring";
import { fungiesProvider } from "../../../../../payments/src/providers/fungies";
import { lemonsqueezyProvider } from "../../../../../payments/src/providers/lemonsqueezy";
import { payhipProvider } from "../../../../../payments/src/providers/payhip";
import {
  PAYMENT_PROVIDERS,
  isEnabledPaymentProvider,
  type PaymentProviderSetting,
} from "../../../../../payments/src/settings_registry";

const VERIFIER_FACTORIES: Record<string, () => PaymentProviderPort> = {
  polar: () => new PolarAdapter(),
  paddle: () => new PaddleAdapter(),
  creem: () => new CreemAdapter(),
  whop: () => new WhopAdapter(),
  fungies: () => new LegacyPaymentAdapterWrapper(fungiesProvider),
  lemonsqueezy: () => new LegacyPaymentAdapterWrapper(lemonsqueezyProvider),
  payhip: () => new LegacyPaymentAdapterWrapper(payhipProvider),
  fastspring: () => new LegacyPaymentAdapterWrapper(fastspringProvider),
};

// Every registered provider with a reviewed verifier is instantiated from PAYMENT_PROVIDERS. Each provider has one endpoint
// (webhookEndpoint, ADR 0069). The launch switch (providers.json "enabled", or the inline defaults) decides whether a
// verified delivery is processed or recorded for manual review. It never decides which provider a delivery belongs to.
/** Builds webhook verifier adapters for every registered provider in `providers` (defaults to `PAYMENT_PROVIDERS`). */
export function buildWebhookVerifiers(
  providers: Record<string, PaymentProviderSetting> = PAYMENT_PROVIDERS,
): PaymentProviderPort[] {
  const out: PaymentProviderPort[] = [];
  for (const name of Object.keys(providers)) {
    const factory = VERIFIER_FACTORIES[name];
    if (factory) out.push(factory());
  }
  return out;
}

/** The one verifier for a provider's own endpoint, found by its registry `route` token (ADR 0069). The URL names the
 *  provider, and that provider's secret must verify the delivery, so no other verifier is offered the request. `enabled`
 *  is the launch switch: a switched-off endpoint only records a verified delivery for manual review. Undefined for an
 *  unknown route, or a route with no reviewed verifier. */
export function webhookEndpoint(route: string): { adapter: PaymentProviderPort; enabled: boolean } | undefined {
  for (const [name, setting] of Object.entries(PAYMENT_PROVIDERS)) {
    if (setting.route !== route) continue;
    const factory = VERIFIER_FACTORIES[name];
    if (!factory) return undefined;
    return { adapter: factory(), enabled: isEnabledPaymentProvider(name) };
  }
  return undefined;
}

/** Names of providers that have a verifier. A rail for any other provider cannot be verified, so it must not take a buyer. */
export function verifiedProviderNames(): Set<string> {
  return new Set(buildWebhookVerifiers().map((a) => a.providerName));
}
