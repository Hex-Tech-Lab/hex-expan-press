/**
 * The webhook's part of a buyer's own copy (ADR 0104): saves the buyer's contact, writes the row that pins the file that was bought, and
 * queues the job that marks it and sends the link. Each step can be repeated, and only all three together may be answered with a 200.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { dbFault } from "../../../payments/src/db_fault.ts";
import { productionDeps, saleDeliveryConfirmed } from "../../../payments/src/delivery.ts";
import { DeliveryBlockedError } from "../../../payments/src/delivery_errors.ts";
import { deliverySendBegun } from "../../../payments/src/delivery_sends_store.ts";
import { persistSaleContact, saleContactRecorded, type SaleContactWriteOutcome, type SaleRecord } from "../../../payments/src/ledger.ts";
import { queueMarkCopy } from "../../../payments/src/mark_queue.ts";
import { isPdfRelease } from "../../../payments/src/release_key.ts";
import { SaleArtifacts, type SoldRelease } from "../../../payments/src/sale_artifacts.ts";
import { GLOBAL, saleContactsCaptureOn } from "../../../payments/src/settings_registry.ts";
import { getSupabaseAdmin } from "../../../payments/src/supabase_admin.ts";
import { requestSignal } from "../../../payments/src/webhook_budget.ts";

interface Handover {
  sale: SaleRecord;
  productAlias: string;
  buyerEmail?: string;
  deadlineAt?: number;
  /** This event booked the sale, so no earlier event can have written its row. */
  firstEvent: boolean;
}

/** True: the job has the sale, or its copy is closed, and nothing may be sent from here. False: this sale gets the shared file, sent the ordinary way. */
export async function handOverToMarking(input: Handover): Promise<boolean> {
  const { sale, buyerEmail, deadlineAt } = input;
  // With the switch off, a new sale asks nothing of the tables for marked copies.
  if (input.firstEvent && !GLOBAL.watermark.enabled) return false;
  const { provider, sale_id: saleId } = sale;
  const signal = requestSignal(deadlineAt) ?? AbortSignal.timeout(GLOBAL.payments.webhook_total_budget_ms);
  const sb = await getSupabaseAdmin();
  // Without a database nothing can be marked. The ordinary path has its own answer to that.
  if (!sb && !GLOBAL.watermark.enabled) return false;
  if (!sb) throw new Error("a marked copy is due, but there is no database client");
  const rows = new SaleArtifacts(sb, signal);

  // The row decides, not the switch: a sale that began with a marked copy never ends with the shared file.
  let sold: SoldRelease | null = null;
  const row = await rows.state(provider, saleId, { tableMayBeMissing: !GLOBAL.watermark.enabled });
  // Refunded or past its time: nothing is sent any more, and no address may be stored again.
  if (row?.status === "purged") return true;
  if (!row) {
    if (!GLOBAL.watermark.enabled) return false;
    // Without a store or a key the job cannot make any copy. Then the provider sends the event again until the site is set up.
    // Loaded only here: it brings the PDF library, which an ordinary sale does not need.
    const { markingSetupGaps } = await import("./marking_setup.ts");
    const gaps = markingSetupGaps();
    if (gaps.length > 0) throw new Error(`marked copies are switched on, but this site is not ready for them: ${gaps.join("; ")}`);
    if (await sendHasBegun(provider, saleId, deadlineAt, signal)) return false;
    const product = await productionDeps(deadlineAt).db.productForAlias(provider, input.productAlias);
    const release = product && (await approvedRelease(sb, product.id, signal));
    if (!product || !release?.path) throw new DeliveryBlockedError("no_release_file", saleId);
    if (!isPdfRelease(release.path)) return false;
    if (!release.sha256) throw new Error(`the product of sale ${saleId} has no release_sha256, so its file cannot be pinned for marking`);
    sold = { provider, sale_id: saleId, product_id: product.id, release_path: release.path, release_sha256: release.sha256.trim().toLowerCase() };
  } else if (await saleDeliveryConfirmed(provider, saleId, deadlineAt)) {
    // The job sent the link and stopped before it could write that down. Without this the daily check would list the sale for ever.
    if (row.status === "built" && row.last_error !== null) await rows.recordSent(provider, saleId);
    // The buyer has the book. The row is kept longer than the contact, so a late repeat would find no address here.
    return true;
  }
  // A repeated event needs no address when an earlier one has stored it.
  if (input.firstEvent || !(await saleContactRecorded(provider, saleId, signal))) {
    const outcome = await saveContact(sale, buyerEmail, signal);
    // Past its time, or deleted because the buyer asked: like a closed row.
    if (outcome === "expired" && !input.firstEvent) return true;
    // The event that books a sale never ends this quietly: that buyer is owed a book.
    if (outcome === "expired") throw new DeliveryBlockedError("no_email", saleId);
  }
  if (sold) await rows.open(sold);
  // The last try is part of the trigger: an event that is sent again by hand after the job gave up must not be dropped as a repeat, also
  // not when the job gives up a second time.
  await queueMarkCopy({ provider, saleId, productAlias: input.productAlias }, row ? `webhook:${row.status}:${row.attempts}:${row.last_error ?? ""}` : "webhook:new", deadlineAt);
  return true;
}

/** Both in one read: an address and a SHA-256 of two different releases would never fit. */
async function approvedRelease(sb: SupabaseClient, productId: string, signal: AbortSignal): Promise<{ path: string | null; sha256: string | null }> {
  const { data, error } = await sb.from("products").select("release_path, release_sha256").eq("id", productId).abortSignal(signal).single();
  if (error) throw new Error(`the release of product ${productId} could not be read: ${dbFault(error)}`);
  return { path: data.release_path as string | null, sha256: data.release_sha256 as string | null };
}

/** An earlier event of this sale, from before the switch was turned on, has sent the shared link or has begun to. */
async function sendHasBegun(provider: string, saleId: string, deadlineAt: number | undefined, signal: AbortSignal): Promise<boolean> {
  if (await saleDeliveryConfirmed(provider, saleId, deadlineAt)) return true;
  return await deliverySendBegun({ provider, saleId, sendKind: GLOBAL.delivery.send_kind }, signal);
}

/** The job reads the buyer from sale_contacts, so here the address is stored before anything is queued. */
async function saveContact(sale: SaleRecord, buyerEmail: string | undefined, signal: AbortSignal): Promise<SaleContactWriteOutcome> {
  if (!buyerEmail) throw new DeliveryBlockedError("no_email", sale.sale_id);
  if (!saleContactsCaptureOn()) throw new Error("a marked copy needs payments.sale_contacts_capture_enabled, which is off");
  const outcome = await persistSaleContact({ sale, buyerEmail, signal });
  if (outcome === "expired") return outcome;
  // An address that cannot be stored was reported there. An earlier event can have stored a good one.
  if (!(await saleContactRecorded(sale.provider, sale.sale_id, signal))) throw new DeliveryBlockedError("no_email", sale.sale_id);
  return outcome;
}
