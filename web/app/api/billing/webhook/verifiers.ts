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
import { reportPaymentFault } from "../../../../../payments/src/fault_reporter";

// Fault reporter area for a registered provider that has no reviewed verifier (a label, not a tunable value).
const VERIFIER_AREA = "webhook.verifier";
const warnedMissingVerifiers = new Set<string>();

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
    if (factory) {
      out.push(factory());
    } else if (warnedMissingVerifiers.has(name)) {
      console.warn(`[${VERIFIER_AREA}] provider '${name}' is registered but has no reviewed webhook verifier (already reported to Sentry in this process)`);
    } else {
      warnedMissingVerifiers.add(name);
      // A registered provider with no verifier cannot verify a delivery, so it is skipped. The skip is reported, never silent.
      reportPaymentFault(new Error(`provider '${name}' is registered but has no reviewed webhook verifier; it is not offered deliveries`), {
        area: VERIFIER_AREA,
        level: "warning",
        tags: { path: "registered_without_verifier", provider: name },
      });
    }
  }
  return out;
}

// A registry route is the provider's URL segment under /api/billing/webhook/. Only this token shape is a usable endpoint.
const ROUTE_TOKEN = /^[A-Za-z0-9_-]+$/;
// Registry faults found while looking up routes, reported once per fault key in this process. Keys come from the registry,
// never from the request, so the set is bounded by the number of providers.
const reportedRouteFaults = new Set<string>();

function reportRouteFaultOnce(key: string, message: string, tags: Record<string, string>, level: "error" | "warning" = "error"): void {
  if (reportedRouteFaults.has(key)) {
    console.warn(`[${VERIFIER_AREA}] ${message} (already reported to Sentry in this process)`);
    return;
  }
  reportedRouteFaults.add(key);
  reportPaymentFault(new Error(message), { area: VERIFIER_AREA, level, tags });
}

/** The provider's route when it is a usable URL token, else undefined. */
function usableRoute(setting: PaymentProviderSetting | undefined): string | undefined {
  const route = (setting as { route?: unknown } | undefined)?.route;
  return typeof route === "string" && ROUTE_TOKEN.test(route) ? route : undefined;
}

/** Registry providers that claim `route`, in registry order. */
function routeOwners(route: string): string[] {
  return Object.entries(PAYMENT_PROVIDERS)
    .filter(([, setting]) => usableRoute(setting) === route)
    .map(([name]) => name);
}

/** True when `route` names registry providers but cannot serve them: two providers claim it, its one provider has no
 *  reviewed verifier, or it is a provider's configured route that is not a usable URL token. The registry lookups report
 *  these faults themselves (webhookEndpoint and verifiedProviderNames), so the route handler does not report them again. */
export function isRegistryRouteFault(route: string): boolean {
  const owners = routeOwners(route);
  if (owners.length > 1 || (owners.length === 1 && !VERIFIER_FACTORIES[owners[0]])) return true;
  return Object.values(PAYMENT_PROVIDERS).some((setting) => {
    const configured = (setting as { route?: unknown } | undefined)?.route;
    return configured === route && usableRoute(setting) === undefined;
  });
}

/** The one verifier for a provider's own endpoint, found by its registry `route` token (ADR 0069). The URL names the
 *  provider, and that provider's secret must verify the delivery, so no other verifier is offered the request. `enabled`
 *  is the launch switch: a switched-off endpoint only records a verified delivery for manual review. Undefined for an
 *  unknown route, a route with no reviewed verifier, or a route two providers claim: an ambiguous route serves neither
 *  provider (fail closed, reported once), because picking one by registry order would leave the other unreachable. */
export function webhookEndpoint(route: string): { adapter: PaymentProviderPort; enabled: boolean } | undefined {
  const owners = routeOwners(route);
  if (owners.length === 0) return undefined;
  if (owners.length > 1) {
    reportRouteFaultOnce(`ambiguous:${route}`, `route '${route}' is claimed by providers ${owners.join(", ")}; it serves none of them until the registry is fixed`, {
      path: "ambiguous_route",
      route,
    });
    return undefined;
  }
  const name = owners[0];
  const factory = VERIFIER_FACTORIES[name];
  if (!factory) {
    // The route names a provider with no reviewed verifier: the endpoint answers 404, and the reason is reported once.
    reportRouteFaultOnce(`no_verifier:${route}`, `route '${route}' names provider '${name}', which has no reviewed webhook verifier`, {
      path: "route_without_verifier",
      provider: name,
    }, "warning");
    return undefined;
  }
  return { adapter: factory(), enabled: isEnabledPaymentProvider(name) };
}

/** Names of providers whose deliveries can be verified: a reviewed verifier and a usable route that no other provider
 *  claims. A rail for any other provider could take a buyer whose sale no webhook endpoint can record, so it must not take
 *  one (fail closed). A provider with a verifier but no usable route is reported once. */
export function verifiedProviderNames(): Set<string> {
  const names = new Set<string>();
  for (const [name, setting] of Object.entries(PAYMENT_PROVIDERS)) {
    if (!Object.prototype.hasOwnProperty.call(VERIFIER_FACTORIES, name)) continue;
    const route = usableRoute(setting);
    if (route === undefined) {
      reportRouteFaultOnce(`no_route:${name}`, `provider '${name}' has a verifier but no usable webhook route; it takes no buyer`, {
        path: "provider_without_route",
        provider: name,
      });
      continue;
    }
    if (routeOwners(route).length > 1) {
      reportRouteFaultOnce(`ambiguous:${route}`, `route '${route}' is claimed by providers ${routeOwners(route).join(", ")}; it serves none of them until the registry is fixed`, {
        path: "ambiguous_route",
        route,
      });
      continue;
    }
    names.add(name);
  }
  return names;
}
