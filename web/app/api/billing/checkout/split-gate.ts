import * as Sentry from "@sentry/nextjs";
import type { NextResponse } from "next/server";
import { reportPaymentFault } from "../../../../../payments/src/fault_reporter";
import { GLOBAL } from "../../../../../payments/src/settings_registry";
import { effectiveCreatorSplitPctAsync, liveSplitContradictsOwner } from "../../../../../payments/src/terms";
import { buyerReadSignal } from "../../../../src/lib/buyer-read";
import { creatorHandleOf, isHouseProduct, retryAfterUnavailable, transientLookupUnavailable, type ProductRow } from "./checkout-helpers";

/** The split in force now, or null when there is none. Throws when it cannot be read. */
async function splitInForce(product: ProductRow): Promise<number | null> {
  // The product row's own handle only (no fallback to the request's reference): the webhook reads it from the row too, and a
  // product with no store id or no handle can never be booked there.
  const handle = creatorHandleOf(product, "");
  const storeProductId = product.store_product_id;
  if (!handle || !storeProductId?.trim()) return null;
  return await effectiveCreatorSplitPctAsync(handle, storeProductId, new Date().toISOString(), buyerReadSignal());
}

/**
 * Split gate. The webhook books a sale only when the creator split resolves (creator_terms), for house and creator products alike.
 * Without one the buyer would pay for a sale that every webhook retry refuses, so checkout refuses first. It asks the webhook's own
 * resolver, which builds its client through getSupabaseAdmin() as this route does, so both read the same database.
 * A live product is also refused when its terms row does not match its owner type (ADR 0100, private register). The database checks
 * that when the product goes live and when a live product changes its release or creator, not when a terms row starts later.
 * Returns the refusal, or null when checkout may continue.
 */
export async function refuseUnresolvedSplit(product: ProductRow, productRef: string): Promise<NextResponse | null> {
  let split: number | null;
  try {
    split = await splitInForce(product);
  } catch (err) {
    // A failed or timed-out read does not mean the split is missing: a transient 503, reported like the route's other failed reads.
    console.error(`[billing/checkout] split read failed for '${productRef}': ${err instanceof Error ? err.message : String(err)}`);
    Sentry.captureException(err, { tags: { surface: "checkout_route", reason: "split_read_failed" } });
    return transientLookupUnavailable();
  }
  if (split === null) return refuse("split_unresolved", `product '${productRef}' has no creator split in force (creator_terms), so its sale could not be booked`);
  if (liveSplitContradictsOwner(product.checkout_mode, split, isHouseProduct(product))) {
    return refuse("split_owner_mismatch", `the creator split in force for live product '${productRef}' does not match its owner type (creator_terms, creators.is_house)`);
  }
  return null;
}

function refuse(code: "split_unresolved" | "split_owner_mismatch", why: string): NextResponse {
  reportPaymentFault(new Error(`checkout refused: ${why}`), { area: "billing.checkout", level: "error", tags: { path: code } });
  const res = retryAfterUnavailable(
    "This book cannot be bought right now. Nothing was charged. Please try again later.",
    code,
    GLOBAL.payments.checkout_no_rail_retry_after_seconds,
  );
  res.headers.set("Cache-Control", "no-store");
  return res;
}
