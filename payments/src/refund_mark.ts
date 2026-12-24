import type { SupabaseClient } from "@supabase/supabase-js";
import type { RefundPart } from "../../src/domain/payments/payments.port.ts";
import { DEFAULT_PAYMENT_PROVIDERS } from "./settings_registry.ts";

/**
 * The lasting record that a sale was refunded in full: one audit_log row, written once under its unique idempotency_key.
 * Whop refunds never reach the orders ledger, so an orders lookup alone would miss them. The key is indexed (unique), so both
 * reads below are single index lookups and need no migration.
 */
const REFUNDED_EVENT = "SALE_REFUNDED";
const markKey = (provider: string, saleId: string): string => `${REFUNDED_EVENT}:${provider}:${saleId}`;

/** Writes the mark. Repeating it is a no-op. Throws on a database fault. */
export async function markSaleRefunded(sb: SupabaseClient, provider: string, saleId: string, signal: AbortSignal): Promise<void> {
  const { error } = await sb
    .from("audit_log")
    .upsert(
      { event: REFUNDED_EVENT, details: { provider, sale_id: saleId }, idempotency_key: markKey(provider, saleId) },
      { onConflict: "idempotency_key", ignoreDuplicates: true },
    )
    .abortSignal(signal);
  if (error) throw new Error(`refund mark: write failed: ${error.message}`);
}

/**
 * True when the sale carries the mark. Delivery knows the provider and passes it. The download route does not, because
 * download_events has no provider column, so it asks for every known provider: if two providers ever used the same sale id, a
 * refund of one would also stop the other's download, and the buyer would be sent to support. Throws on a database fault.
 */
export async function saleIsRefunded(sb: SupabaseClient, saleId: string, signal: AbortSignal, provider?: string): Promise<boolean> {
  const providers = provider === undefined ? Object.keys(DEFAULT_PAYMENT_PROVIDERS) : [provider];
  const { data, error } = await sb
    .from("audit_log")
    .select("id")
    .in("idempotency_key", providers.map((name) => markKey(name, saleId)))
    .limit(1)
    .abortSignal(signal);
  if (error) throw new Error(`refund mark: lookup failed: ${error.message}`);
  return (data ?? []).length > 0;
}

/** Settled refunds of a sale, one audit_log row per refund id and amount, so a sale's refunds can be added up. */
const PART_EVENT = "SALE_REFUND_PART";

/** What is known of one refund. Null when the provider sent no usable amount: the refund happened, so it must not be forgotten. */
export type RecordedPart = (RefundPart & { /** Two equally clear notices of this refund name different amounts. */ disputed?: true }) | null;

const money = (sum: { amount: number; currency: string } | undefined): string => (sum ? `${sum.amount}${sum.currency.toUpperCase()}` : "none");

/**
 * The clearer record of one refund: the one naming what the processor moved, then any amount, then none. Of two alike, the smaller,
 * marked as disputed when they differ, so that it can prove a full refund but never a partial one.
 */
function clearer(known: RecordedPart, next: RecordedPart): RecordedPart {
  const rank = (part: RecordedPart): number => (part ? (part.original ? 2 : 1) : 0);
  if (rank(known) !== rank(next)) return rank(known) > rank(next) ? known : next;
  const sum = (part: RecordedPart): { amount: number; currency: string } | undefined => part?.original ?? part ?? undefined;
  // Equal originals can carry other dollars. The smaller of those wins too, so the answer never depends on the order of the rows.
  const gap = (sum(next)?.amount ?? 0) - (sum(known)?.amount ?? 0) || (next?.amount ?? 0) - (known?.amount ?? 0);
  const smaller = gap < 0 ? next : known;
  const differ = money(sum(known)) !== money(sum(next)) || known?.disputed || next?.disputed;
  return smaller && differ ? { ...smaller, disputed: true } : smaller;
}

/**
 * Records one settled refund. A repeated notice writes nothing; a later notice of the same refund with another amount is kept beside
 * the first, because a later notice can name the money the processor moved when the first did not. Throws on a database fault.
 */
export async function recordRefundPart(sb: SupabaseClient, provider: string, saleId: string, refundId: string, part: RefundPart | null, signal: AbortSignal): Promise<void> {
  const { error } = await sb
    .from("audit_log")
    .upsert(
      { event: PART_EVENT, details: { provider, sale_id: saleId, refund_id: refundId, refunded: part }, idempotency_key: `${PART_EVENT}:${provider}:${saleId}:${refundId}:${money(part ?? undefined)}:${money(part?.original)}` },
      { onConflict: "idempotency_key", ignoreDuplicates: true },
    )
    .abortSignal(signal);
  if (error) throw new Error(`refund part: write failed: ${error.message}`);
}

/** Every settled refund recorded for a sale, each refund id once. The event column is indexed. Throws on a database fault. */
export async function readRefundParts(sb: SupabaseClient, provider: string, saleId: string, signal: AbortSignal): Promise<RecordedPart[]> {
  const { data, error } = await sb
    .from("audit_log")
    .select("details")
    .eq("event", PART_EVENT)
    .eq("details->>provider", provider)
    .eq("details->>sale_id", saleId)
    .abortSignal(signal);
  if (error) throw new Error(`refund part: lookup failed: ${error.message}`);
  const byRefund = new Map<string, RecordedPart>();
  for (const row of data ?? []) {
    const { refund_id: id, refunded } = row.details as { refund_id: string; refunded: RecordedPart };
    const known = byRefund.get(id);
    byRefund.set(id, known === undefined ? refunded : clearer(known, refunded));
  }
  return [...byRefund.values()];
}
