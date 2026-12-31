// The one rule for whether a payment rail can book a product's sale. The checkout page and the checkout route both use it, so the page
// never offers a provider the route would refuse, and never names another one than the route picks (audit F213-01, 2026-12-24).
import type { NextResponse } from "next/server";
import { PAYMENT_ROUTING } from "../../../../../payments/config/routing";
import { reportPaymentFault } from "../../../../../payments/src/fault_reporter";
import { liveRailReadinessProblem, noActiveRailResponse, railCredentialProblem } from "./checkout-helpers";
import { sandboxOriginProblem, sandboxOriginRefusal, type SandboxOriginProblem } from "./sandbox-origin";

interface Rail {
  provider: string;
  checkout_url: string;
}

export type RailProblem =
  | { gate: "origin"; problem: SandboxOriginProblem }
  | { gate: "live_provider"; detail: string }
  | { gate: "credential"; detail: string };

/** Why this rail cannot book a sale of this product here, or null when it can. The gates are in the order the buyer's answer needs. */
export function railProblem(host: string, checkoutMode: string | null | undefined, rail: Rail): RailProblem | null {
  const origin = sandboxOriginProblem(host, checkoutMode, rail.provider, rail.checkout_url);
  if (origin) return { gate: "origin", problem: origin };
  const live = liveRailReadinessProblem(checkoutMode, rail.provider, PAYMENT_ROUTING.kyc_passed);
  if (live) return { gate: "live_provider", detail: `provider_mode=${live.providerMode} kyc_passed=${live.kycPassed}` };
  const credential = railCredentialProblem(checkoutMode, rail.provider);
  return credential ? { gate: "credential", detail: credential } : null;
}

/** Reports a rail the route leaves out, and gives the answer for a product with no other rail. */
export function refuseRail(product: string, checkoutMode: string | null | undefined, provider: string, found: RailProblem): NextResponse {
  if (found.gate === "origin") return sandboxOriginRefusal(product, found.problem, provider);
  const path = found.gate === "live_provider" ? "live_provider_not_ready" : "rail_credential_mode_mismatch";
  reportPaymentFault(new Error(`checkout rail refused: provider '${provider}' ${found.detail}, product mode is ${checkoutMode}`), {
    area: "billing.checkout",
    level: "error",
    tags: { path, provider },
  });
  return noActiveRailResponse();
}
