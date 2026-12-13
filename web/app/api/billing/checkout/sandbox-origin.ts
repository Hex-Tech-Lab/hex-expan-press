// Sandbox origin gate (ADR 0061 amendment, PR #172). pay-test.expanpress.com is the sandbox and KYC checkout origin. It shares this
// handler with pay.expanpress.com, so the handler has to refuse anything live there: a live product, or a rail whose provider is not
// in sandbox mode. The live origin keeps its own gates (S3, liveRailReadinessProblem); this module only narrows pay-test.
import type { NextRequest, NextResponse } from "next/server";
import { paymentProviderSetting } from "../../../../../payments/src/settings_registry";
import { reportPaymentFault } from "../../../../../payments/src/fault_reporter";
import { jsonError } from "./checkout-helpers";

/** Must equal PAY_TEST_HOST in web/proxy.ts and web/next.config.ts (PR #173). */
export const SANDBOX_CHECKOUT_HOST = "pay-test.expanpress.com";

export type SandboxOriginProblem = "live_product_on_sandbox_origin" | "live_provider_on_sandbox_origin";

/** The request's host, lowercased, with a trailing dot removed (pay-test.expanpress.com. is the same DNS name). */
export function checkoutRequestHost(request: NextRequest): string {
  return request.nextUrl.hostname.toLowerCase().replace(/\.$/, "");
}

/**
 * Null when the request may go on. On the sandbox origin, the product must be checkout_mode=sandbox and, once a rail is chosen,
 * its provider must be registered with provider_mode=sandbox. An unset provider mode refuses (fail closed). Any other host: null.
 */
export function sandboxOriginProblem(
  host: string,
  checkoutMode: string | null | undefined,
  provider?: string,
): SandboxOriginProblem | null {
  if (host !== SANDBOX_CHECKOUT_HOST) return null;
  if (checkoutMode !== "sandbox") return "live_product_on_sandbox_origin";
  if (provider !== undefined && paymentProviderSetting(provider)?.provider_mode !== "sandbox") return "live_provider_on_sandbox_origin";
  return null;
}

/** 403 for a sandbox-origin refusal, reported once at error level: a live path reaching pay-test is a misconfiguration. */
export function sandboxOriginRefusal(product: string, problem: SandboxOriginProblem, provider?: string): NextResponse {
  console.error(`[billing/checkout] ${problem} for '${product}'${provider ? ` (provider '${provider}')` : ""} — answering 403`);
  reportPaymentFault(new Error(`checkout refused: ${problem} for product '${product}'${provider ? ` (provider '${provider}')` : ""}`), {
    area: "billing.checkout",
    level: "error",
    tags: { path: problem, ...(provider ? { provider } : {}) },
  });
  return jsonError(403, "Checkout forbidden: this origin takes sandbox checkouts only", problem);
}
