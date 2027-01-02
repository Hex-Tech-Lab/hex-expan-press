/**
 * whop_checkout.ts — carries the buyer's consent to Whop through a checkout configuration (F-1 on PR #171).
 *
 * A Whop plan link (https://whop.com/checkout/plan_…) takes no metadata parameter, so a consent ticked on our checkout page
 * cannot ride on the link the way Creem's metadata[…] parameter does. Whop's API can: POST /checkout_configurations with
 * variant_id (the plan) and metadata returns a purchase_url, and Whop copies that metadata onto the payment, so the
 * payment.succeeded webhook carries it back (data.metadata), where whop.adapter.ts reads it as buyerEmailConsent.
 *
 * PLAN:
 * 1. Read the rail checkout_url's last path segment. A plan link (plan_<id>) names the plan; the plan is read back from Whop
 *    for its account, because Whop's create requires account_id (cubic P1, PR 171), and for its redirect_url, which is kept. A checkout-configuration link (ch_<id>,
 *    the shape Whop's dashboard hands out) is read back to get its plan, its account, its redirect_url and its checkout
 *    settings (affiliate code, payment-method overrides, 3-D Secure level), which the new configuration keeps. A link of any
 *    other shape, or a plan or configuration with no account, is refused (the route then refuses the checkout; consent is
 *    never dropped).
 * 2. Build the client like the quote lookup in whop.adapter.ts: api_key_env and base_urls[provider_mode] from the settings
 *    registry, the key read from process.env at call time and never logged. A missing value refuses, it never falls back.
 * 3. Create the configuration with metadata { <buyer_consent_metadata_key>: "true"|"false", reference_id: the link source, product_id }
 *    (consent and source only when given). The call is bounded by
 *    the registry whop_checkout_timeout_ms (abort signal and SDK timeout) with no SDK retries, so a slow Whop cannot hold a buyer.
 * 4. Accept the purchase_url only when it is https on whop.com or one of its subdomains, so a malformed answer cannot send the
 *    buyer to another host. Every refusal is reported through reportPaymentFault and returned, never thrown.
 * The Whop calls are injectable, so tests run without the network. The read and the create share one time budget.
 */
import { WhopClient } from "@whop/sdk";
import { GLOBAL, buyerLinkOrigin, paymentProviderSetting, type PaymentProviderSetting } from "../../../payments/src/settings_registry.ts";
import { reportPaymentFault } from "../../../payments/src/fault_reporter.ts";
import { credentialMode } from "../../../payments/src/credential_mode.ts";

export type WhopThreeDsLevel = "mandate_challenge" | "mandate_if_required" | "frictionless_if_required";

export interface WhopCheckoutConfigurationRequest {
  variant_id: string;
  account_id: string;
  metadata: Record<string, string>;
  redirect_url?: string;
  affiliate_code?: string;
  payment_method_configuration?: object;
  three_ds_level?: WhopThreeDsLevel;
}

/** What the new configuration copies from an existing ch_ configuration. */
export interface WhopExistingConfiguration {
  variant?: { id?: string | null } | null;
  account_id?: string | null;
  redirect_url?: string | null;
  affiliate_code?: string | null;
  payment_method_configuration?: object | null;
  three_ds_level?: string | null;
}

/** What we read from a plan: its owning account, where Whop sends the buyer after paying, and what it sells (whop_offer.ts). */
export interface WhopPlanAccount {
  account?: { id?: string | null } | null;
  redirect_url?: string | null;
  /** Null for a price that belongs to no product. */
  product?: { id?: unknown } | null;
  initial_price?: number | null;
  currency?: string | null;
  billing_type?: string | null;
  visibility?: string | null;
}

/** The Whop calls this module makes. Each gets the milliseconds left in the shared budget. */
export interface WhopCheckoutApi {
  create: (request: WhopCheckoutConfigurationRequest, timeoutMs: number) => Promise<{ purchase_url?: string | null } | null | undefined>;
  retrieve: (id: string, timeoutMs: number) => Promise<WhopExistingConfiguration | null | undefined>;
  plan: (id: string, timeoutMs: number) => Promise<WhopPlanAccount | null | undefined>;
}

export type WhopConsentCheckout = { ok: true; url: string; planId: string } | { ok: false; reason: string };

/** What the rail link names: a plan, or a checkout configuration to read the plan from. */
export type WhopRailRef = { kind: "plan"; id: string } | { kind: "configuration"; id: string };

export interface WhopConsentCheckoutInput {
  /** The rail checkout_url (already trimmed and checked by the route). */
  railUrl: string;
  /** The buyer's consent as the checkout parsed it. Left out: the metadata says nothing about consent, and the order stores none. */
  consent?: boolean;
  /** The source named in the link the buyer followed (the src value, already cleaned). Never the click id, which is one buyer's. */
  source?: string;
  /** Our product id, copied into the metadata so a payment can be traced to the checkout that made it. */
  productId: string;
  /** Our thank-you page. Used when Whop shows no address of its own on the rail's plan or configuration. */
  returnUrl?: string | undefined;
}

export const PLAN_ID_RE = /^plan_[A-Za-z0-9]+$/;
const ACCOUNT_ID_RE = /^biz_[A-Za-z0-9]+$/;
const THREE_DS_LEVELS: ReadonlySet<string> = new Set(["mandate_challenge", "mandate_if_required", "frictionless_if_required"]);
const CONFIGURATION_ID_RE = /^ch_[A-Za-z0-9]+$/;
const AREA = "whop.checkout";
/** The metadata key of the link source. Paddle and Polar use the same name; whop.adapter.ts reads it. */
export const REFERENCE_KEY = "reference_id";

/** What a Whop rail link names (last path segment), or null for any other link shape. */
export function whopRailRefFromUrl(railUrl: string): WhopRailRef | null {
  let url: URL;
  try {
    url = new URL(railUrl);
  } catch {
    return null;
  }
  const last = url.pathname.split("/").filter(Boolean).pop() ?? "";
  if (PLAN_ID_RE.test(last)) return { kind: "plan", id: last };
  if (CONFIGURATION_ID_RE.test(last)) return { kind: "configuration", id: last };
  return null;
}

/** The plan id from a Whop plan link (last path segment), or null when the link is not a plan link. */
export function whopPlanIdFromUrl(railUrl: string): string | null {
  const ref = whopRailRefFromUrl(railUrl);
  return ref?.kind === "plan" ? ref.id : null;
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

function sameOrigin(url: string, origin: string | null): boolean {
  return origin !== null && URL.canParse(url) && new URL(url).origin === origin;
}

/** With a consent the buyer is stopped, so it is an error. With only a link source the sale goes on, so it is a warning of its own kind. */
function refusal(consent: boolean | undefined, reason: string): WhopConsentCheckout {
  const lost = consent === undefined;
  reportPaymentFault(new Error(lost ? `whop checkout without its link source: ${reason}` : `whop consent checkout refused: ${reason}`), {
    area: AREA,
    level: lost ? "warning" : "error",
    tags: { path: lost ? "source_checkout_refused" : "consent_checkout_refused" },
  });
  return { ok: false, reason };
}

/** The SDK-backed Whop calls, built from the registry entry. Refused with a reason when a registry value or the key is missing. */
export function sdkWhopCheckoutApi(
  setting: PaymentProviderSetting | undefined,
): { ok: true; api: WhopCheckoutApi } | { ok: false; reason: string } {
  const apiKeyEnv = setting?.api_key_env;
  if (!apiKeyEnv) return { ok: false, reason: "api_key_env is not set in the settings registry" };
  const apiKey = process.env[apiKeyEnv];
  if (!apiKey) return { ok: false, reason: `missing ${apiKeyEnv}` };
  const mode = setting?.provider_mode;
  if (mode !== "live" && mode !== "sandbox") return { ok: false, reason: "provider_mode is missing or unknown in the settings registry" };
  if (credentialMode(apiKeyEnv) !== mode) return { ok: false, reason: `the name ${apiKeyEnv} does not say ${mode}, the provider_mode` };
  const baseUrl = setting?.base_urls?.[mode];
  if (!baseUrl) return { ok: false, reason: `base_urls.${mode} is not set in the settings registry` };
  const client = (timeoutMs: number) =>
    new WhopClient({ token: apiKey, baseUrl, timeoutInSeconds: Math.max(1, Math.ceil(timeoutMs / 1000)), maxRetries: 0 });
  const api: WhopCheckoutApi = {
    // payment_method_configuration is copied as Whop returned it, so it is passed back in Whop's own request type.
    create: (request, timeoutMs) =>
      client(timeoutMs).checkoutConfigurations.create(request as Parameters<WhopClient["checkoutConfigurations"]["create"]>[0], {
        abortSignal: AbortSignal.timeout(timeoutMs),
      }),
    retrieve: (id, timeoutMs) => client(timeoutMs).checkoutConfigurations.retrieve({ id }, { abortSignal: AbortSignal.timeout(timeoutMs) }),
    plan: (id, timeoutMs) => client(timeoutMs).variants.retrieve({ id }, { abortSignal: AbortSignal.timeout(timeoutMs) }),
  };
  return { ok: true, api };
}

/**
 * Where the new configuration sends the buyer after paying: where the rail's own plan or configuration does, else our thank-you page.
 * Whop shows no address on a plan whose product was made with one (tried in the sandbox on 1 January 2027), so ours is needed.
 * An address at Whop counts only when it is on this deployment's own site: the live site has no record of a sandbox sale, and a buyer
 * of the live site must not land anywhere else. Ours follows that rule already (buyerLinkOrigin).
 */
function returnAddress(redirect: string | null | undefined, ours: string | undefined): { redirect_url?: string } {
  const address = typeof redirect === "string" && sameOrigin(redirect, buyerLinkOrigin()) ? redirect : ours;
  return address === undefined ? {} : { redirect_url: address };
}

/**
 * Creates a Whop checkout configuration that carries the buyer's consent, and answers its purchase_url.
 * Never throws: every refusal is reported and returned as { ok: false, reason }.
 */
export async function createWhopConsentCheckout(
  input: WhopConsentCheckoutInput,
  api?: WhopCheckoutApi,
  now: () => number = Date.now,
): Promise<WhopConsentCheckout> {
  const refused = (reason: string): WhopConsentCheckout => refusal(input.consent, reason);
  const ref = whopRailRefFromUrl(input.railUrl);
  if (!ref) return refused("the rail checkout_url is not a Whop plan or checkout-configuration link (…/plan_<id> or …/ch_<id>)");

  let whop = api;
  if (!whop) {
    const built = sdkWhopCheckoutApi(paymentProviderSetting("whop"));
    if (!built.ok) return refused(built.reason);
    whop = built.api;
  }

  const deadline = now() + GLOBAL.payments.whop_checkout_timeout_ms;
  const left = (): number => Math.max(1, deadline - now());
  const metadata: Record<string, string> = {
    ...(input.consent !== undefined ? { [GLOBAL.delivery.buyer_consent_metadata_key]: String(input.consent) } : {}),
    ...(input.source !== undefined ? { [REFERENCE_KEY]: input.source } : {}),
    product_id: input.productId,
  };
  try {
    let request: WhopCheckoutConfigurationRequest;
    if (ref.kind === "configuration") {
      const existing = await whop.retrieve(ref.id, left());
      const planId = existing?.variant?.id;
      if (typeof planId !== "string" || !PLAN_ID_RE.test(planId)) return refused("the rail's checkout configuration has no plan (variant) id");
      const accountId = existing?.account_id;
      if (typeof accountId !== "string" || !ACCOUNT_ID_RE.test(accountId)) return refused("the rail's checkout configuration has no account id");
      request = { variant_id: planId, account_id: accountId, metadata };
      Object.assign(request, returnAddress(existing?.redirect_url, input.returnUrl));
      // Keep the rail's own checkout settings, so a consenting buyer gets the same checkout as one who does not consent.
      if (typeof existing?.affiliate_code === "string" && existing.affiliate_code !== "") request.affiliate_code = existing.affiliate_code;
      if (existing?.payment_method_configuration && typeof existing.payment_method_configuration === "object") {
        request.payment_method_configuration = existing.payment_method_configuration;
      }
      if (typeof existing?.three_ds_level === "string" && THREE_DS_LEVELS.has(existing.three_ds_level)) {
        request.three_ds_level = existing.three_ds_level as WhopThreeDsLevel;
      }
    } else {
      const plan = await whop.plan(ref.id, left());
      const accountId = plan?.account?.id;
      if (typeof accountId !== "string" || !ACCOUNT_ID_RE.test(accountId)) return refused("the rail's plan has no account id");
      request = { variant_id: ref.id, account_id: accountId, metadata, ...returnAddress(plan?.redirect_url, input.returnUrl) };
    }
    if (deadline - now() <= 0) return refused("the Whop read used the whole time budget");
    const created = await whop.create(request, left());
    const purchaseUrl = created?.purchase_url;
    if (!isWhopPurchaseUrl(purchaseUrl)) return refused("the checkout configuration has no https whop.com purchase_url");
    return { ok: true, url: purchaseUrl.trim(), planId: request.variant_id };
  } catch (err) {
    // The error name only: an SDK error message can echo request details.
    return refused(`Whop read or create failed: ${err instanceof Error ? err.name : "unknown error"}`);
  }
}
