import * as Sentry from "@sentry/nextjs";
import type { NextResponse } from "next/server";
import { z } from "zod";
import { reportPaymentFault } from "../../../../../payments/src/fault_reporter";
import { buyerRead } from "../../../../src/lib/buyer-read";
import { checkoutDb } from "../../../../src/lib/checkout-db";
import { jsonError, productNotFound, transientLookupUnavailable, type ProductRow } from "./checkout-helpers";

/**
 * The checkout's one database read: public.checkout_snapshot (migration 20261222120000, ADR-0079 option 1). The function resolves
 * the product reference, runs the consent gate or the house pin check in SQL, and returns the rails, all from one call. This
 * module turns its answer into the route's responses. Consent rows and file hashes never leave the database.
 */

export const CONSENT_VERIFICATION_FAILED = "Checkout consent verification failed";
// Fault reporter area, shared with route.ts. A label, not a tunable value.
const CHECKOUT_AREA = "billing.checkout";

const gateSchema = z.discriminatedUnion("allowed", [
  z.object({ kind: z.enum(["house", "creator"]), allowed: z.literal(true), reason: z.null() }),
  z.object({
    kind: z.enum(["house", "creator"]),
    allowed: z.literal(false),
    reason: z.enum(["not_launched", "product_unpriced", "owner_unresolvable", "consents_not_active", "release_hash_mismatch"]),
  }),
]);

// Strict on what decides a sale (status, gate). Price, mode and rails stay loose here because the route judges each of them itself
// and answers its own refusal for a bad value.
const snapshotSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("not_found") }),
  z.object({ status: z.literal("ambiguous") }),
  z.object({ status: z.literal("needs_handle") }),
  z.object({
    status: z.literal("ok"),
    product: z.object({
      id: z.string().min(1),
      store_product_id: z.string().nullish(),
      checkout_mode: z.string().nullish(),
      paddle_price_id: z.string().nullish(),
      price_usd: z.union([z.string(), z.number()]).nullish(),
      creators: z.object({ handle: z.string().nullish(), is_house: z.boolean().nullish() }).nullish(),
    }),
    gate: gateSchema,
    rails: z.array(z.unknown()),
  }),
]);

export type CheckoutGate = z.infer<typeof gateSchema>;
export type SnapshotRead = { product: ProductRow; gate: CheckoutGate; rails: unknown[] } | { response: NextResponse };

/** Reads the snapshot for a product reference. A malformed answer throws, and the route's fail-closed catch answers 500. */
export async function readCheckoutSnapshot(product: string): Promise<SnapshotRead> {
  const db = checkoutDb();
  if (!db) {
    console.error("[billing/checkout] SUPABASE_URL or SUPABASE_PUBLISHABLE_KEY unset — consent gate cannot run, failing closed");
    // A missing database client on the revenue path is a deploy misconfiguration: report it.
    Sentry.captureException(new Error("checkout: database client unavailable"), { tags: { surface: "checkout_route", reason: "checkout_db_unavailable" } });
    return { response: jsonError(500, CONSENT_VERIFICATION_FAILED) };
  }
  // The buyer waits on this call, so it has the registry deadline. A call aborted at the deadline comes back as an error below.
  const { data, error } = await buyerRead(db.rpc("checkout_snapshot", { p_product: product }));
  if (error) {
    console.error(`[billing/checkout] checkout_snapshot failed for '${product}': ${error.message}`);
    // A failed read on a revenue path is an incident: report it. It is a transient database read, so 503 with Retry-After.
    Sentry.captureException(new Error(`checkout: snapshot read failed: ${error.message}`), { tags: { surface: "checkout_route", reason: "snapshot_read_failed" } });
    return { response: transientLookupUnavailable() };
  }
  const snapshot = snapshotSchema.parse(data);
  switch (snapshot.status) {
    case "ok":
      return { product: snapshot.product, gate: snapshot.gate, rails: snapshot.rails };
    case "ambiguous":
      console.error(`[billing/checkout] bare slug '${product}' matches more than one creator's product — refusing to guess`);
      return { response: jsonError(409, "Product slug is shared by more than one creator. Use <handle>/<product_slug>.", "product_slug_ambiguous") };
    case "needs_handle":
      return { response: jsonError(400, "A product slug alone does not identify a product. Use <handle>/<product_slug> or the product id.", "product_ref_requires_handle") };
    case "not_found":
      return { response: productNotFound(product) };
  }
}

/** The refusal for the gate verdict, reported, or null when checkout may continue. */
export function gateRefusal(product: string, gate: CheckoutGate): NextResponse | null {
  if (gate.allowed) return null;
  if (gate.reason === "owner_unresolvable") {
    console.error(`[billing/checkout] product owner unresolvable for '${product}' — failing closed`);
    // A product with no owner is a data-integrity fault on a revenue path: report it.
    Sentry.captureException(new Error("checkout: product owner unresolvable"), { tags: { surface: "checkout_route", reason: "owner_unresolvable" } });
    return jsonError(500, CONSENT_VERIFICATION_FAILED);
  }
  // A refused buyer: reported at warning level, so the 403 is never silent.
  const refuse = (path: string, cause: string, message: string, status = 403, code?: string): NextResponse => {
    reportPaymentFault(new Error(`checkout refused: ${cause}`), { area: CHECKOUT_AREA, level: "warning", tags: { path } });
    return jsonError(status, message, code);
  };
  // The route refuses an unlaunched or unpriced product before it asks for the verdict. These two answer the same way if the
  // database is stricter than the route.
  if (gate.reason === "not_launched") {
    return refuse(gate.reason, `product '${product}' is not launched`, "Checkout forbidden: product is not launched");
  }
  if (gate.reason === "product_unpriced") {
    return refuse(gate.reason, `product '${product}' has no usable price`, "Product has no price and is not available for purchase", 409, "product_unpriced");
  }
  if (gate.reason === "consents_not_active") {
    return refuse(gate.reason, `product '${product}' is missing an active creator consent (C1, C2 or C3)`, "Checkout forbidden: required creator consents are not active");
  }
  return gate.kind === "house"
    ? refuse("house_release_hash_mismatch", `house product '${product}' release hash does not match its pinned digest`, "Checkout forbidden: release hash mismatch")
    : refuse("release_hash_mismatch", `product '${product}' release hash does not match the active C2 approval`, "Checkout forbidden: release hash mismatch");
}
