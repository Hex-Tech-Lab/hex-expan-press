// Checkout routes for one product. Built from the routing config (payments/config/routing.ts), never from database weights.
// MatrixRouter picks among the routes it is given: turn-taking and the breaker stay there. Checkout only passes the routes
// and acts on the answer.
import { PAYMENT_PROVIDER_SWITCHES, PAYMENT_ROUTING, PHASE1_PROVIDERS, type PaymentRouting, type WeightedProvider } from "../config/routing.ts";
import { reportPaymentFault } from "./fault_reporter.ts";
import type { ProviderRoute } from "../../src/domain/settings/settings.port.ts";

export interface RailRow {
  provider: string;
}

// The providers the active mode uses, in the order the config lists them.
export function providersInUse(routing: PaymentRouting = PAYMENT_ROUTING): string[] {
  switch (routing.mode) {
    case "single":
      return routing.single.fallback === null ? [routing.single.primary] : [routing.single.primary, routing.single.fallback];
    case "distribute":
      return routing.distribute.weights.map((w) => w.provider);
    case "cascade":
      return [...routing.cascade.order];
    case "two_d":
      return [...routing.two_d.weights.map((w) => w.provider), ...routing.two_d.cascade];
    default:
      return [];
  }
}

// The contract violations of the routing config. An empty list means valid. Checkout answers 503 on a violation (reported),
// and a test pins the shipped config. Only the active mode's block is checked.
export function validateRouting(
  routing: PaymentRouting = PAYMENT_ROUTING,
  switches: Record<string, { enabled: boolean }> = PAYMENT_PROVIDER_SWITCHES,
): string[] {
  const errors: string[] = [];
  const phase1 = new Set<string>(PHASE1_PROVIDERS);
  const modes = ["single", "distribute", "cascade", "two_d"];
  if (!modes.includes(routing.mode)) return ["mode_unknown"];

  const used = providersInUse(routing);
  if (used.length === 0) errors.push("no_providers");
  for (const provider of used) {
    if (!phase1.has(provider)) errors.push(`provider_not_phase1:${provider}`);
    else if (switches[provider]?.enabled !== true) errors.push(`provider_switched_off:${provider}`);
  }
  if (new Set(used).size !== used.length) errors.push("provider_listed_twice");
  if (!Number.isSafeInteger(routing.breaker_down_ms) || routing.breaker_down_ms <= 0) errors.push("breaker_down_ms_invalid");
  if (new Set(used).size > 1 && !(routing.kyc_passed.whop && routing.kyc_passed.paddle)) {
    errors.push("second_provider_before_both_kyc");
  }

  switch (routing.mode) {
    case "single": {
      if (routing.single.fallback === routing.single.primary) errors.push("fallback_equals_primary");
      break;
    }
    case "distribute": {
      if (routing.distribute.weights.length === 0) errors.push("distribute_empty");
      if (routing.distribute.weights.some((w) => !(Number.isFinite(w.weight) && w.weight > 0))) errors.push("distribute_weight_not_positive");
      break;
    }
    case "cascade": {
      if (routing.cascade.order.length === 0) errors.push("cascade_empty");
      break;
    }
    case "two_d": {
      if (routing.two_d.weights.length === 0) errors.push("two_d_tier_empty");
      if (routing.two_d.weights.some((w) => !(Number.isFinite(w.weight) && w.weight > 0))) errors.push("two_d_weight_not_positive");
      break;
    }
  }
  return errors;
}

// The routes MatrixRouter may choose from for one product, for the active mode. A provider with no rail for this product is
// not offered. A product with no route at all has nothing to sell, and checkout refuses it. Routes for providers outside the
// config are never built, so an unrouted rail row can never take a buyer.
export function checkoutRoutes(rails: readonly RailRow[], routing: PaymentRouting = PAYMENT_ROUTING): ProviderRoute[] {
  const { routes, dropped } = planRoutes(rails, routing);
  if (routes.length > 0) {
    for (const provider of new Set(dropped)) {
      reportPaymentFault(new Error(`routing: configured provider '${provider}' has no rail for this product and is not offered`), {
        area: "checkout_routes",
        level: "warning",
        tags: { provider, mode: routing.mode, path: "route_dropped" },
      });
    }
  }
  return routes;
}

/** The rails the routing can use. The checkout page reads them too, so it never offers a provider the routing leaves out. Reports nothing. */
export function routedRails<R extends RailRow>(rails: readonly R[], routing: PaymentRouting = PAYMENT_ROUTING): R[] {
  const { routes } = planRoutes(rails, routing);
  return rails.filter((rail) => routes.some((route) => route.provider === rail.provider));
}

function planRoutes(rails: readonly RailRow[], routing: PaymentRouting): { routes: ProviderRoute[]; dropped: string[] } {
  const has = (provider: string) => rails.some((rail) => rail.provider === provider);
  // A configured provider with no rail for this product is dropped from the routes. That silently changes the split (distribute
  // 50/50 becomes 100/0), so each drop is reported at warning level. Drops are collected and reported only when a route remains:
  // with no route left the checkout route reports the refusal (no_routed_rail) once, so one refusal is one event (cubic P2, PR 170).
  const dropped: string[] = [];
  const positive = (list: readonly WeightedProvider[]): ProviderRoute[] => {
    dropped.push(...list.filter((w) => !has(w.provider)).map((w) => w.provider));
    return list.filter((w) => has(w.provider)).map((w) => ({ provider: w.provider, weight: w.weight }));
  };
  const cascadeTier = (order: readonly string[]): ProviderRoute[] => {
    dropped.push(...order.filter((p) => !has(p)));
    return order.filter((p) => has(p)).map((p) => ({ provider: p, weight: 0 }));
  };
  const build = (): ProviderRoute[] => {
    switch (routing.mode) {
      case "single": {
        // Single uses the primary at weight 1, and adds the fallback at weight 0 only when it has a rail (line below). Weight 1 keeps the primary positive.
        const { primary, fallback } = routing.single;
        if (!has(primary)) return [];
        const routes: ProviderRoute[] = [{ provider: primary, weight: 1 }];
        if (fallback !== null && has(fallback)) routes.push({ provider: fallback, weight: 0 });
        else if (fallback !== null) dropped.push(fallback);
        return routes;
      }
      case "distribute":
        return positive(routing.distribute.weights);
      case "cascade":
        return cascadeTier(routing.cascade.order);
      case "two_d":
        return [...positive(routing.two_d.weights), ...cascadeTier(routing.two_d.cascade)];
      default:
        return [];
    }
  };
  return { routes: build(), dropped };
}
