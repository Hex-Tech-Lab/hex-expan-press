/**
 * whop_checkout.ts — carries the buyer's consent to Whop through a checkout configuration (F-1 on PR #171).
 *
 * A Whop plan link (https://whop.com/checkout/plan_…) takes no metadata parameter, so a consent ticked on our checkout page
 * cannot ride on the link the way Creem's metadata[…] parameter does. Whop's API can: POST /checkout_configurations with
 * variant_id (the plan) and metadata returns a purchase_url, and Whop copies that metadata onto the payment, so the
 * payment.succeeded webhook carries it back (data.metadata), where whop.adapter.ts reads it as buyerEmailConsent.
 *
 * PLAN:
 * 1. Read the plan id from the rail checkout_url: the last path segment, which must look like plan_<id>. Any other link shape
 *    cannot be turned into a configuration, so it is refused (the route then refuses the checkout; consent is never dropped).
 * 2. Build the client like the quote lookup in whop.adapter.ts: api_key_env and base_urls[provider_mode] from the settings
 *    registry, the key read from process.env at call time and never logged. A missing value refuses, it never falls back.
 * 3. Create the configuration with metadata { <buyer_consent_metadata_key>: "true"|"false", product_id }. The call is bounded by
 *    the registry whop_checkout_timeout_ms (abort signal and SDK timeout) with no SDK retries, so a slow Whop cannot hold a buyer.
 * 4. Accept the purchase_url only when it is https on whop.com or one of its subdomains, so a malformed answer cannot send the
 *    buyer to another host. Every refusal is reported through reportPaymentFault and returned, never thrown.
 * The create call is injectable, so tests run without the network.
 */
import { WhopClient } from "@whop/sdk";
import { GLOBAL, paymentProviderSetting, type PaymentProviderSetting } from "../../../payments/src/settings_registry.ts";
import { reportPaymentFault } from "../../../payments/src/fault_reporter.ts";

export interface WhopCheckoutConfigurationRequest {
  variant_id: string;
  metadata: Record<string, string>;
}

/** Creates a checkout configuration and answers its purchase_url (null or absent when Whop gives none). */
export type CreateWhopCheckoutConfiguration = (
  request: WhopCheckoutConfigurationRequest,
  timeoutMs: number,
) => Promise<{ purchase_url?: string | null } | null | undefined>;

export type WhopConsentCheckout = { ok: true; url: string; planId: string } | { ok: false; reason: string };

export interface WhopConsentCheckoutInput {
  /** The rail checkout_url (already trimmed and checked by the route). */
  railUrl: string;
  /** The buyer's consent as the checkout parsed it. */
  consent: boolean;
  /** Our product id, copied into the metadata so a payment can be traced to the checkout that made it. */
  productId: string;
}

const PLAN_ID_RE = /^plan_[A-Za-z0-9]+$/;
const AREA = "whop.checkout";

/** The plan id from a Whop plan link (last path segment), or null when the link is not a plan link. */
export function whopPlanIdFromUrl(railUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(railUrl);
  } catch {
    return null;
  }
  const last = url.pathname.split("/").filter(Boolean).pop() ?? "";
  return PLAN_ID_RE.test(last) ? last : null;
}

/** True when the purchase URL is https on whop.com or a subdomain of it. */
export function isWhopPurchaseUrl(raw: unknown): raw is string {
  if (typeof raw !== "string" || raw.trim() === "") return false;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase();
  return url.protocol === "https:" && url.username === "" && url.password === "" && (host === "whop.com" || host.endsWith(".whop.com"));
}

function refused(reason: string, level: "error" | "warning" = "error"): WhopConsentCheckout {
  reportPaymentFault(new Error(`whop consent checkout refused: ${reason}`), { area: AREA, level, tags: { path: "consent_checkout_refused" } });
  return { ok: false, reason };
}

/** The SDK-backed create call, built from the registry entry. Null with a reason when a registry value or the key is missing. */
export function sdkCreateCheckoutConfiguration(
  setting: PaymentProviderSetting | undefined,
): { ok: true; create: CreateWhopCheckoutConfiguration } | { ok: false; reason: string } {
  const apiKeyEnv = setting?.api_key_env;
  if (!apiKeyEnv) return { ok: false, reason: "api_key_env is not set in the settings registry" };
  const apiKey = process.env[apiKeyEnv];
  if (!apiKey) return { ok: false, reason: `missing ${apiKeyEnv}` };
  const mode = setting?.provider_mode;
  if (mode !== "live" && mode !== "sandbox") return { ok: false, reason: "provider_mode is missing or unknown in the settings registry" };
  const baseUrl = setting?.base_urls?.[mode];
  if (!baseUrl) return { ok: false, reason: `base_urls.${mode} is not set in the settings registry` };
  const create: CreateWhopCheckoutConfiguration = async (request, timeoutMs) => {
    const client = new WhopClient({ token: apiKey, baseUrl, timeoutInSeconds: Math.max(1, Math.ceil(timeoutMs / 1000)), maxRetries: 0 });
    return client.checkoutConfigurations.create(request, { abortSignal: AbortSignal.timeout(timeoutMs) });
  };
  return { ok: true, create };
}

/**
 * Creates a Whop checkout configuration that carries the buyer's consent, and answers its purchase_url.
 * Never throws: every refusal is reported and returned as { ok: false, reason }.
 */
export async function createWhopConsentCheckout(
  input: WhopConsentCheckoutInput,
  create?: CreateWhopCheckoutConfiguration,
): Promise<WhopConsentCheckout> {
  const planId = whopPlanIdFromUrl(input.railUrl);
  if (!planId) return refused("the rail checkout_url is not a Whop plan link (…/plan_<id>)");

  let createFn = create;
  if (!createFn) {
    const built = sdkCreateCheckoutConfiguration(paymentProviderSetting("whop"));
    if (!built.ok) return refused(built.reason);
    createFn = built.create;
  }

  const metadata: Record<string, string> = {
    [GLOBAL.delivery.buyer_consent_metadata_key]: String(input.consent),
    product_id: input.productId,
  };
  try {
    const created = await createFn({ variant_id: planId, metadata }, GLOBAL.payments.whop_checkout_timeout_ms);
    const purchaseUrl = created?.purchase_url;
    if (!isWhopPurchaseUrl(purchaseUrl)) return refused("the checkout configuration has no https whop.com purchase_url");
    return { ok: true, url: purchaseUrl.trim(), planId };
  } catch (err) {
    // The error name only: an SDK error message can echo request details.
    return refused(`checkout configuration create failed: ${err instanceof Error ? err.name : "unknown error"}`);
  }
}
