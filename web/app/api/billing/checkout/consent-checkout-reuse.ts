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

/** Per rail link: until when no checkout with a link source is asked of Whop, because one just failed. Rail links are our own settings. */
const sourcePauseUntil = new Map<string, number>();

export type SourceRoom = "ok" | "off" | "paused" | "full";

/**
 * Whether a checkout may carry this link source. The source stands in the page address, so invented ones must not use up our Whop
 * quota: "full" when it would be one more than payments.whop_source_checkouts_max. "off" when the settings switch it off (with no
 * sharing, nothing would bound the calls). "paused" for a while after a failure; a consent is then carried without the source.
 */
export function roomForSource(input: WhopConsentCheckoutInput, now: number = performance.now()): SourceRoom {
  if (GLOBAL.payments.whop_consent_checkout_reuse_ms === 0 || GLOBAL.payments.whop_source_checkouts_max === 0) return "off";
  dropOld(now);
  if (shared.has(keyOf(input))) return "ok";
  if (now < (sourcePauseUntil.get(input.railUrl) ?? 0)) return "paused";
  let withSource = 0;
  for (const entry of shared.values()) if (entry.source) withSource += 1;
  return withSource < GLOBAL.payments.whop_source_checkouts_max ? "ok" : "full";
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
    // Counted from the failure, not from the start of the call, which may have waited for its whole time limit.
    if (input.source !== undefined) sourcePauseUntil.set(input.railUrl, performance.now() + GLOBAL.payments.whop_source_pause_ms);
  };
  // The caller still receives a rejection: it awaits entry.made itself.
  entry.made.then((result) => {
    if (!result.ok) forget();
  }, forget);
  return entry.made;
}

/** A checkout that is already made and still fresh, or null. Asks nothing of Whop. */
export async function readyWhopConsentCheckout(input: WhopConsentCheckoutInput, now: number = performance.now()): Promise<string | null> {
  const known = shared.get(keyOf(input));
  if (!known || now - known.at >= GLOBAL.payments.whop_consent_checkout_reuse_ms) return null;
  const made = await known.made.catch(() => null);
  return made?.ok ? made.url : null;
}

/** Test seam: how many checkouts are remembered. */
export function sharedConsentCheckoutCountForTest(): number {
  return shared.size;
}

/** Test seam: forgets every shared checkout. */
export function resetSharedConsentCheckoutsForTest(): void {
  shared.clear();
  sourcePauseUntil.clear();
}
