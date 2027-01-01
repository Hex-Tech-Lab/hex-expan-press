import type { NextResponse } from "next/server";
import { GLOBAL } from "../../../../../payments/src/settings_registry";
import { reportPaymentFault } from "../../../../../payments/src/fault_reporter";
import { consentCarriedByRail, jsonError, retryAfterUnavailable, withBuyerEmailOf, type CheckoutRail } from "./checkout-helpers";
import { readyWhopConsentCheckout, roomForSource, sharedWhopConsentCheckout } from "./consent-checkout-reuse";

// Fault reporter area, shared with route.ts. A label, not a tunable value.
const CHECKOUT_AREA = "billing.checkout";

export type ConsentCarry = { ok: true; redirectUrl: string } | { ok: false; response: NextResponse };

export interface ConsentCarryInput {
  rail: CheckoutRail;
  productId: string;
  /** Our thank-you page for this buyer (thanksUrlOf). */
  returnUrl?: string | undefined;
  /** The redirect the route built from the rail (with any link parameters). */
  redirectUrl: string;
  /** True when the Paddle overlay answers this request: the overlay carries consent as custom_data. */
  overlayCarries: boolean;
  /** The buyer's consent: true only when the box was ticked. */
  consent: boolean | undefined;
  /** The link source and click id as <src>[:<dub_id>], or "direct" (attributionRef). */
  attribution: string;
  /** A HEAD probe follows no redirect, so it must not create anything at a provider. The refusal below still applies to it. */
  probe: boolean;
}

/** True when the consent needs nothing from this module: none was given, the overlay answers, or the rail's link carries it. */
function carriedAsIs(input: ConsentCarryInput): boolean {
  return input.consent !== true || input.overlayCarries || consentCarriedByRail(input.rail.provider);
}

/**
 * The refusal half of F-1, which calls no provider: a rail that cannot carry a consent the buyer gave (the Paddle redirect, for
 * one) answers 409 consent_not_carried, reported as an error, so the buyer can untick the updates box or try again later.
 * Nothing is charged and no provider label is written. Returns null when the consent can be carried.
 */
export function refuseUncarriedConsent(input: ConsentCarryInput): NextResponse | null {
  const { rail } = input;
  if (carriedAsIs(input) || rail.provider === "whop") return null;
  reportPaymentFault(
    new Error(`checkout refused: buyer consent given but provider '${rail.provider}' cannot carry it (no overlay and no consent metadata on its checkout link)`),
    { area: CHECKOUT_AREA, level: "error", tags: { path: "consent_not_carried" } },
  );
  return jsonError(
    409,
    "This payment provider cannot record your email preference. Untick the box about email updates to continue, or try again later.",
    "consent_not_carried",
  );
}

/**
 * The link source to give Whop with this checkout, or undefined: another provider (its own link or overlay carries the source), a probe,
 * no source named, or too many different sources at the moment. Only the source goes, never the click id: it is one buyer's, so it
 * could not be shared. A sale without a stored source counts as "no link known".
 */
function sourceForWhop(input: ConsentCarryInput): string | undefined {
  if (input.rail.provider !== "whop" || input.probe) return undefined;
  const source = input.attribution.split(":", 1)[0];
  if (source === "" || source === "direct") return undefined;
  const consent = input.consent === true ? { consent: true } : {};
  const room = roomForSource({ railUrl: input.rail.checkout_url, productId: input.productId, source, ...consent });
  if (room === "ok") return source;
  if (room !== "full") return undefined; // switched off, or paused after a failure that was already reported
  reportPaymentFault(new Error("whop checkout without its link source: too many different sources at the moment"), {
    area: CHECKOUT_AREA,
    level: "warning",
    tags: { path: "source_checkouts_full" },
  });
  return undefined;
}

/** The checkout that carries only the source. Null when Whop cannot make one: knowing the link is never worth a lost sale. */
async function sourceCheckout(input: ConsentCarryInput, source: string): Promise<string | null> {
  try {
    const created = await sharedWhopConsentCheckout({ railUrl: input.rail.checkout_url, productId: input.productId, returnUrl: input.returnUrl, source });
    return created.ok ? withBuyerEmailOf(input.redirectUrl, created.url, input.rail.provider) : null;
  } catch (err) {
    reportPaymentFault(err, { area: CHECKOUT_AREA, level: "warning", tags: { path: "source_checkout_failed" } });
    return null;
  }
}

/**
 * F-1 (PR #171 review): a consent the buyer gave is carried to the provider, or the checkout is refused before any redirect.
 * It is never dropped on the way to the sale (which would record buyer_email_consent as NULL).
 * - Carried as is: no consent given, the overlay answers, or the rail's link carries consent metadata (Creem).
 * - Whop: a checkout configuration, shared for a few minutes, carries it as metadata; the buyer goes to its purchase_url. If Whop cannot make one, the
 *   checkout answers 503 with Retry-After (the fault is reported by whop_checkout.ts).
 * - Whop without a consent, but with a link source: the same kind of checkout carries the source. If Whop cannot make one, the buyer
 *   gets the plain link and only the source is missing.
 * - Any other rail: refused by refuseUncarriedConsent. The route calls that first, so its split gate runs between the two.
 */
export async function carryConsent(input: ConsentCarryInput): Promise<ConsentCarry> {
  const { rail, redirectUrl } = input;
  const source = sourceForWhop(input);
  if (carriedAsIs(input)) return { ok: true, redirectUrl: source === undefined ? redirectUrl : ((await sourceCheckout(input, source)) ?? redirectUrl) };
  const refusal = refuseUncarriedConsent(input);
  if (refusal) return { ok: false, response: refusal };
  // A HEAD probe answers as the GET would, but creates no checkout configuration at Whop.
  if (input.probe) return { ok: true, redirectUrl };
  const created = await sharedWhopConsentCheckout({ railUrl: rail.checkout_url, consent: true, productId: input.productId, returnUrl: input.returnUrl, ...(source !== undefined ? { source } : {}) });
  // A failure with the source must not cost the buyer a checkout that is ready without it; Whop is not asked a second time.
  const url = created.ok ? created.url : source === undefined ? null : await readyWhopConsentCheckout({ railUrl: rail.checkout_url, consent: true, productId: input.productId });
  if (url !== null) return { ok: true, redirectUrl: withBuyerEmailOf(redirectUrl, url, rail.provider) };
  return {
    ok: false,
    response: retryAfterUnavailable(
      "We could not record your email preference with the payment provider just now. Please try again shortly, or untick the box about email updates to continue.",
      "consent_checkout_unavailable",
      GLOBAL.payments.checkout_no_rail_retry_after_seconds,
    ),
  };
}
