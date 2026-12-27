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
  if (error) throw Object.assign(new Error(`refund mark: lookup failed: ${error.message}`), { code: error.code });
  return (data ?? []).length > 0;
}

/** When the sale was marked as refunded in full, or null without the mark. Throws on a database fault. */
export async function refundedInFullAt(sb: SupabaseClient, provider: string, saleId: string, signal: AbortSignal): Promise<string | null> {
  const { data, error } = await sb.from("audit_log").select("at").eq("event", REFUNDED_EVENT).eq("idempotency_key", markKey(provider, saleId)).abortSignal(signal).maybeSingle();
  if (error) throw Object.assign(new Error(`refund mark: lookup failed: ${error.message}`), { code: error.code });
  return (data as { at: string } | null)?.at ?? null;
}

/** Small enough that the sale ids of one page fit into the address of the lookup that follows. */
const MARKS_PER_PAGE = 100;

export interface RefundMark {
  provider: string;
  saleId: string;
}

/** Every sale that carries the mark, oldest first, page by page. Throws on a database fault. */
export async function* refundMarkPages(sb: SupabaseClient, signal: AbortSignal): AsyncGenerator<RefundMark[]> {
  for (let after = 0; ; ) {
    const { data, error } = await sb
      .from("audit_log")
      .select("id, details")
      .eq("event", REFUNDED_EVENT)
      .gt("id", after)
      .order("id", { ascending: true })
      .limit(MARKS_PER_PAGE)
      .abortSignal(signal);
    if (error) throw new Error(`refund mark: list failed (${error.code || "no code"})`);
    const rows = (data ?? []) as Array<{ id: number; details: { provider: string; sale_id: string } }>;
    if (rows.length > 0) yield rows.map(({ details }) => ({ provider: details.provider, saleId: details.sale_id }));
    if (rows.length < MARKS_PER_PAGE) return;
    after = rows[rows.length - 1].id;
  }
}

/** Settled refunds of a sale, one audit_log row per refund id and amount, so a sale's refunds can be added up. */
const PART_EVENT = "SALE_REFUND_PART";
/** Disputes that ended with the money going back. Kept apart from the refunds and never added to them: both can be about the same money. */
const DISPUTE_EVENT = "SALE_DISPUTE_LOST";
export type MoneyBack = "refund" | "dispute";
const eventOf = (kind: MoneyBack): string => (kind === "dispute" ? DISPUTE_EVENT : PART_EVENT);

/** What is known of one refund. Null when the provider sent no usable amount: the refund happened, so it must not be forgotten. */
export type RecordedPart = (RefundPart & {
  /** Two equally clear notices of this refund disagree on the money. */
  disputed?: true;
  /** They name different currencies, so neither amount is the smaller one and the refund proves nothing. */
  incomparable?: true;
}) | null;

const money = (sum: { amount: number; currency: string } | undefined): string => (sum ? `${sum.amount}${sum.currency.toUpperCase()}` : "none");

/** The money a notice names: what the processor moved when it says so, else what was settled. */
const named = (part: RefundPart): { amount: number; currency: string } => part.original ?? part;
/** US dollars sort last, because only dollars are compared with the dollar total. */
const currencyKey = (sum: { currency: string }): string => (sum.currency.toUpperCase() === "USD" ? "~" : sum.currency.toUpperCase());

/** Orders two equally clear notices: smaller amounts first, then by currency. Never by which row was read first. */
function compareNotices(left: RefundPart, right: RefundPart): number {
  const [leftKey, rightKey] = [left, right].map((part) => `${currencyKey(named(part))} ${currencyKey(part)}`);
  if (named(left).amount !== named(right).amount) return named(left).amount - named(right).amount;
  if (left.amount !== right.amount) return left.amount - right.amount;
  if (leftKey === rightKey) return 0;
  return leftKey < rightKey ? -1 : 1;
}

/**
 * One record of two notices that both name what the processor moved, or both do not. An amount beats none. Otherwise the first in
 * compareNotices, marked as disputed when they name different money or were settled in different currencies, so that it can prove
 * a full refund but never a partial one. When they name different currencies, there is no smaller one, and the refund proves
 * nothing. The same money settled at another rate is not a dispute. Called for notices of the same kind (combine).
 */
function clearer(known: RecordedPart, next: RecordedPart): RecordedPart {
  if (!known || !next) return known ?? next;
  const first = compareNotices(next, known) < 0 ? next : known;
  const differ = money(named(known)) !== money(named(next)) || currencyKey(known) !== currencyKey(next) || known.disputed || next.disputed;
  const incomparable = currencyKey(named(known)) !== currencyKey(named(next)) || known.incomparable || next.incomparable;
  if (incomparable) return { ...first, disputed: true, incomparable: true };
  return differ ? { ...first, disputed: true } : first;
}

/**
 * One record of all notices of a refund, whatever their order. Those naming what the processor moved are the clearest, and decide.
 * A notice that names only settled money agrees with them when any of them names its currency; a currency none of them names is a
 * contradiction, and the refund proves nothing.
 */
function combine(notices: RecordedPart[]): RecordedPart {
  const clearest = notices.filter((notice) => notice?.original);
  const others = notices.filter((notice) => !notice?.original);
  if (clearest.length === 0) return others.reduce(clearer);
  const record = clearest.reduce(clearer);
  const currencies = new Set(clearest.flatMap((notice) => (notice ? [currencyKey(notice), currencyKey(named(notice))] : [])));
  const contradicted = others.some((notice) => notice && !currencies.has(currencyKey(notice)));
  return record && contradicted ? { ...record, disputed: true, incomparable: true } : record;
}

/**
 * Records one settled refund. A repeated notice writes nothing; a later notice of the same refund with another amount is kept beside
 * the first, because a later notice can name the money the processor moved when the first did not. Throws on a database fault.
 */
export async function recordRefundPart(sb: SupabaseClient, provider: string, saleId: string, refundId: string, part: RefundPart | null, signal: AbortSignal, kind: MoneyBack = "refund"): Promise<void> {
  const event = eventOf(kind);
  const { error } = await sb
    .from("audit_log")
    .upsert(
      { event, details: { provider, sale_id: saleId, refund_id: refundId, refunded: part }, idempotency_key: `${event}:${provider}:${saleId}:${refundId}:${money(part ?? undefined)}:${money(part?.original)}` },
      { onConflict: "idempotency_key", ignoreDuplicates: true },
    )
    .abortSignal(signal);
  if (error) throw new Error(`refund part: write failed: ${error.message}`);
}

/** Every settled refund, or every lost dispute, recorded for a sale, each id once; with onlyId, just that one. The event column is indexed. Throws on a database fault. */
export async function readRefundParts(sb: SupabaseClient, provider: string, saleId: string, signal: AbortSignal, kind: MoneyBack = "refund", onlyId?: string): Promise<RecordedPart[]> {
  const { data, error } = await sb
    .from("audit_log")
    .select("details")
    .eq("event", eventOf(kind))
    .eq("details->>provider", provider)
    .eq("details->>sale_id", saleId)
    .abortSignal(signal);
  if (error) throw new Error(`refund part: lookup failed: ${error.message}`);
  const byRefund = new Map<string, RecordedPart[]>();
  for (const row of data ?? []) {
    const { refund_id: id, refunded } = row.details as { refund_id: string; refunded: RecordedPart };
    if (onlyId !== undefined && id !== onlyId) continue;
    byRefund.set(id, [...(byRefund.get(id) ?? []), refunded]);
  }
  return [...byRefund.values()].map(combine);
}
