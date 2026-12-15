// Sandbox origin gate (ADR 0061 amendment, PR #172). pay-test.expanpress.com is the sandbox and KYC checkout origin. It shares this
// handler with pay.expanpress.com, so the handler has to refuse anything live there: a live product, or a rail whose provider is not
// in sandbox mode. The live origin keeps its own gates (S3, liveRailReadinessProblem); this module only narrows pay-test.
import type { NextRequest, NextResponse } from "next/server";
import { paymentProviderSetting } from "../../../../../payments/src/settings_registry";
import { reportPaymentFault } from "../../../../../payments/src/fault_reporter";
import { PAY_TEST_HOST } from "../../../../src/lib/pay-hosts";
import { jsonError } from "./checkout-helpers";

/** The pay-test host, from the shared pay-hosts module that proxy.ts also reads (PR #173). */
export const SANDBOX_CHECKOUT_HOST = PAY_TEST_HOST;

export type SandboxOriginProblem = "live_product_on_sandbox_origin" | "live_provider_on_sandbox_origin" | "live_checkout_url_on_sandbox_origin";

/** Each provider's own sandbox checkout hosts, only where the provider documents a fixed one. On pay-test a rail's checkout_url
 *  must be on one of these: the generic sandbox test in checkoutUrlProblem reads words in the URL ("sandbox", "test", "stage"),
 *  and a live store can carry such a word in its own subdomain or path. A provider not listed here takes no checkout on pay-test
 *  (fail closed). Paddle is deliberately absent: its checkout URL is the merchant's own default payment link with `?_ptxn=`
 *  appended (developer.paddle.com, default-payment-link), and sandbox accepts any https domain, so no fixed host exists to
 *  allowlist. The earlier `sandbox-buy.paddle.com` entry was unverified and matched no URL the Paddle adapter emits. */
export const SANDBOX_CHECKOUT_HOSTS: Readonly<Record<string, readonly string[]>> = {
  whop: ["sandbox.whop.com"],
};

/** A host value as a comparable name: first entry of a list, port removed, lowercased, trailing dot removed. */
function normalisedHost(value: string | null | undefined): string {
  const first = (value ?? "").split(",")[0].trim().toLowerCase();
  return first.replace(/:\d+$/, "").replace(/\.$/, "");
}

/**
 * The request's host for the origin gate: lowercased, port and trailing dot removed (pay-test.expanpress.com. is the same DNS
 * name). Vercel routes on Host and sets x-forwarded-host to the same value, so these agree in production. If any of the parsed
 * URL, Host or x-forwarded-host names the sandbox origin, the request is treated as pay-test: a disagreement can only make the
 * gate stricter, never let a live checkout through on pay-test.
 */
export function checkoutRequestHost(request: NextRequest): string {
  return hostFromValues(request.nextUrl.hostname, request.headers.get("host"), request.headers.get("x-forwarded-host"));
}

/** The same host rule for a page, which has its request headers but no parsed URL: Host first, then x-forwarded-host. */
export function pageRequestHost(host: string | null, forwardedHost: string | null): string {
  return hostFromValues(host, host, forwardedHost);
}

function hostFromValues(primary: string | null | undefined, ...claims: Array<string | null | undefined>): string {
  const parsed = normalisedHost(primary);
  return [parsed, ...claims.map(normalisedHost)].includes(SANDBOX_CHECKOUT_HOST) ? SANDBOX_CHECKOUT_HOST : parsed;
}

/**
 * Null when the request may go on. On the sandbox origin, the product must be checkout_mode=sandbox and, once a rail is chosen,
 * its provider must be registered with provider_mode=sandbox and its checkout_url must be on one of that provider's own sandbox
 * checkout hosts. An unset provider mode, an unlisted provider or an unparsable URL refuses (fail closed). Any other host: null.
 */
export function sandboxOriginProblem(
  host: string,
  checkoutMode: string | null | undefined,
  provider?: string,
  checkoutUrl?: string,
): SandboxOriginProblem | null {
  if (host !== SANDBOX_CHECKOUT_HOST) return null;
  if (checkoutMode !== "sandbox") return "live_product_on_sandbox_origin";
  if (provider === undefined) return null;
  if (paymentProviderSetting(provider)?.provider_mode !== "sandbox") return "live_provider_on_sandbox_origin";
  if (checkoutUrl !== undefined && !onProviderSandboxHost(provider, checkoutUrl)) return "live_checkout_url_on_sandbox_origin";
  return null;
}

/** The rail URL must be https on the provider's default port with an allowlisted hostname. The hostname alone is not the
 *  origin: `https://sandbox.whop.com:444/` shares the hostname but is a different endpoint. WHATWG URL drops the default
 *  port, so an explicit `:443` still parses to an empty port and passes. */
function onProviderSandboxHost(provider: string, checkoutUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(checkoutUrl);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.port !== "") return false;
  return (SANDBOX_CHECKOUT_HOSTS[provider] ?? []).includes(normalisedHost(url.hostname));
}

/** 403 for a sandbox-origin refusal, reported once at error level (reportPaymentFault writes the console line too): a live path reaching pay-test is a misconfiguration. */
export function sandboxOriginRefusal(product: string, problem: SandboxOriginProblem, provider?: string): NextResponse {
  reportPaymentFault(new Error(`checkout refused: ${problem} for product '${product}'${provider ? ` (provider '${provider}')` : ""}`), {
    area: "billing.checkout",
    level: "error",
    tags: { path: problem, ...(provider ? { provider } : {}) },
  });
  return jsonError(403, "Checkout forbidden: this origin takes sandbox checkouts only", problem);
}
