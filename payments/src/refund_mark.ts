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

/** One settled refund of a sale: one audit_log row per refund id, so a sale's refunds can be added up. */
const PART_EVENT = "SALE_REFUND_PART";

/** Records one settled refund. Its notice can arrive many times; the first row is kept. Throws on a database fault. */
export async function recordRefundPart(sb: SupabaseClient, provider: string, saleId: string, refundId: string, part: RefundPart, signal: AbortSignal): Promise<void> {
  const { error } = await sb
    .from("audit_log")
    .upsert(
      { event: PART_EVENT, details: { provider, sale_id: saleId, refund_id: refundId, refunded: part }, idempotency_key: `${PART_EVENT}:${provider}:${saleId}:${refundId}` },
      { onConflict: "idempotency_key", ignoreDuplicates: true },
    )
    .abortSignal(signal);
  if (error) throw new Error(`refund part: write failed: ${error.message}`);
}

/** Every settled refund recorded for a sale. The event column is indexed. Throws on a database fault. */
export async function readRefundParts(sb: SupabaseClient, provider: string, saleId: string, signal: AbortSignal): Promise<RefundPart[]> {
  const { data, error } = await sb
    .from("audit_log")
    .select("details")
    .eq("event", PART_EVENT)
    .eq("details->>provider", provider)
    .eq("details->>sale_id", saleId)
    .abortSignal(signal);
  if (error) throw new Error(`refund part: lookup failed: ${error.message}`);
  return (data ?? []).map((row) => (row.details as { refunded: RefundPart }).refunded);
}
