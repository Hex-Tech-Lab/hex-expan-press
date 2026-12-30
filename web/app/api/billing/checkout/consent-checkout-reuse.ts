import { GLOBAL } from "../../../../../payments/src/settings_registry";
import { createWhopConsentCheckout, type WhopConsentCheckout, type WhopConsentCheckoutInput } from "../../../../../src/adapters/payments/whop_checkout";

/**
 * One Whop consent checkout per product, rail and link source, shared by every buyer for payments.whop_consent_checkout_reuse_ms (ultrareview
 * finding 3, PR 206). The checkout configuration carries only "consent given", the link source and the product id, nothing about the buyer, and Whop
 * describes it as a reusable link. The route is public, so without this each request created one more, and repeated requests could use
 * up our Whop quota and refuse real buyers. Requests that arrive together share one call. A failure is never kept.
 * Making a new one also drops every entry whose time is over, so the record never outgrows the products asked for in that time.
 * Age is counted on a clock that never jumps, so a corrected system time cannot keep an old checkout alive.
 * Per process: another instance makes its own, which stays far below one per request.
 */
const shared = new Map<string, { at: number; source: boolean; made: Promise<WhopConsentCheckout> }>();

function keyOf(input: WhopConsentCheckoutInput): string {
  return JSON.stringify([input.railUrl, input.productId, input.consent ?? null, input.source ?? null]);
}

function dropOld(now: number): void {
  for (const [key, entry] of shared) {
    if (now - entry.at >= GLOBAL.payments.whop_consent_checkout_reuse_ms) shared.delete(key);
  }
}

/**
 * False when a checkout with this source would be one more than payments.whop_source_checkouts_max. The source stands in the page
 * address, so invented ones must not use up our Whop quota. With no sharing (reuse time 0) nothing bounds them, so the answer is false.
 */
export function roomForSource(input: WhopConsentCheckoutInput, now: number = performance.now()): boolean {
  dropOld(now);
  if (GLOBAL.payments.whop_consent_checkout_reuse_ms === 0) return false;
  if (shared.has(keyOf(input))) return GLOBAL.payments.whop_source_checkouts_max > 0;
  let withSource = 0;
  for (const entry of shared.values()) if (entry.source) withSource += 1;
  return withSource < GLOBAL.payments.whop_source_checkouts_max;
}

export function sharedWhopConsentCheckout(input: WhopConsentCheckoutInput, now: number = performance.now()): Promise<WhopConsentCheckout> {
  const key = keyOf(input);
  const known = shared.get(key);
  if (known && now - known.at < GLOBAL.payments.whop_consent_checkout_reuse_ms) return known.made;
  dropOld(now);
  const entry = { at: now, source: input.source !== undefined, made: createWhopConsentCheckout(input) };
  shared.set(key, entry);
  const forget = (): void => {
    if (shared.get(key) === entry) shared.delete(key);
  };
  // The caller still receives a rejection: it awaits entry.made itself.
  entry.made.then((result) => {
    if (!result.ok) forget();
  }, forget);
  return entry.made;
}

/** Test seam: how many checkouts are remembered. */
export function sharedConsentCheckoutCountForTest(): number {
  return shared.size;
}

/** Test seam: forgets every shared checkout. */
export function resetSharedConsentCheckoutsForTest(): void {
  shared.clear();
}
