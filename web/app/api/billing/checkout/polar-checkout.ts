// The Polar checkout session for the buyer's redirect. The server creates the session with the official SDK, through
// PolarAdapter, so success_url is set on the session itself: Polar returns the buyer to the storefront thank-you page.
import { PolarAdapter } from "../../../../../src/adapters/payments/polar.adapter";
import { GLOBAL, environmentForMode, paymentProviderSetting, type PaymentEnvironment } from "../../../../../payments/src/settings_registry";
import type { ProductRow } from "./checkout-helpers";

export type PolarCheckoutOutcome =
  | { ok: true; url: string }
  | { ok: false; reason: "polar_product_missing" | "polar_thanks_url_missing" | "polar_session_failed"; error?: unknown };

export interface PolarCheckoutInput {
  product: ProductRow;
  creatorHandle: string | undefined;
  attribution: string;
  buyerEmail: string | undefined;
}

/** The Polar product id for this product in this environment, read from the column the registry names. Null when absent. */
export function polarProductIdFor(product: ProductRow, environment: PaymentEnvironment): string | null {
  const column = paymentProviderSetting("polar")?.product_id_envs?.[environment];
  if (!column) return null;
  const value = (product as unknown as Record<string, unknown>)[column];
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/** Creates the Polar checkout session for a buyer. Fails closed (no fallback to the stored link) on any missing input or error. */
export async function createPolarCheckoutUrl(input: PolarCheckoutInput): Promise<PolarCheckoutOutcome> {
  const environment = environmentForMode(input.product.checkout_mode === "live" ? "live" : "sandbox");
  const productId = polarProductIdFor(input.product, environment);
  if (!productId) return { ok: false, reason: "polar_product_missing" };
  if (!input.creatorHandle) return { ok: false, reason: "polar_thanks_url_missing" };
  const landing = GLOBAL.storefront.b2c_landing_url.replace(/\/$/, "");
  const thanks = GLOBAL.storefront.thanks_path_template.replace("{handle}", encodeURIComponent(input.creatorHandle));
  try {
    const session = await new PolarAdapter(environment).createCheckout({
      productId,
      userId: input.product.creator_id ?? "",
      buyerEmail: input.buyerEmail ?? "",
      successUrl: `${landing}${thanks}`,
      attributionId: input.attribution || undefined,
    });
    return { ok: true, url: session.checkoutUrl };
  } catch (error) {
    return { ok: false, reason: "polar_session_failed", error };
  }
}
