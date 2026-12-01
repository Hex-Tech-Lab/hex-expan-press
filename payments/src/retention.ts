/**
 * Buyer contact retention and erasure. The personal data is the buyer email in public.sale_contacts, and the
 * pseudonymous link to the sale is orders.email_hash.
 *
 * - Purge (scheduled through Upstash QStash): deletes contact rows captured before the retention window, and clears
 *   orders.email_hash on sales older than the window. Idempotent: running it twice changes nothing more.
 * - Erasure (after the buyer confirms their own request): removes the contact and clears the identity link on every sale
 *   that the buyer's hash matches. A sale with a refund or provider adjustment on record is held: it keeps its contact
 *   until the window ends, and the response names the reason and the date.
 *
 * Every window and deadline comes from GLOBAL.retention. Store failures throw RetentionStoreError (never a silent skip).
 */
import { getSupabaseAdmin } from "./supabase_admin.ts";
import { GLOBAL } from "./settings_registry.ts";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

/** The retention store could not be used. Callers answer 500 so the scheduler retries, and report it. */
export class RetentionStoreError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "RetentionStoreError";
  }
}

/** Why a sale is held from erasure. Only one reason exists today: a refund or provider adjustment is on record. */
export type RetentionHoldReason = "refund_or_adjustment_on_record";

export interface ErasureResult {
  /** Sales whose buyer contact and identity link were removed. */
  erased_sales: number;
  /** Sales kept, with the reason and the instant after which the buyer's contact is removed. */
  retained: Array<{ reason: RetentionHoldReason; until: string }>;
}

export type ErasureConfirmation =
  | { kind: "not_found" }
  | { kind: "expired" }
  | { kind: "completed"; result: ErasureResult };

type Store = NonNullable<Awaited<ReturnType<typeof getSupabaseAdmin>>>;

async function requireStore(): Promise<Store> {
  const supabase = await getSupabaseAdmin();
  if (!supabase) throw new RetentionStoreError("retention: Supabase service client is not configured");
  return supabase;
}

function fail(step: string, message: string): never {
  throw new RetentionStoreError(`retention: ${step} failed: ${message}`);
}

/** The ISO instant `days` before `now`, for a timestamptz comparison. */
export function retentionCutoffIso(now: Date, days: number): string {
  return new Date(now.getTime() - days * DAY_MS).toISOString();
}

/** The ISO instant `days` after an ISO timestamp. */
function addDaysIso(iso: string, days: number): string {
  return new Date(Date.parse(iso) + days * DAY_MS).toISOString();
}

/** Order events that open or settle a claim. A sale carrying one of these is held until its claim window has passed. */
const ADJUSTMENT_EVENTS = ["refund", "refund_reversal"] as const;

/** A stable key for one sale across the provider and sale id. */
function saleKey(provider: string, saleId: string): string {
  return `${provider}\u0000${saleId}`;
}

/** Rows per page. Matches the PostgREST default maximum of 1,000 rows per response on Supabase. */
const PAGE_ROWS = 1000;

/** Reads every row of a query by paging with `range`, failing loudly on any store error. */
async function fetchAllRows<T>(
  page: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
  step: string,
): Promise<T[]> {
  const rows: T[] = [];
  let from = 0;
  for (;;) {
    const { data, error } = await page(from, from + PAGE_ROWS - 1);
    if (error) fail(step, error.message);
    const chunk = data ?? [];
    if (chunk.length === 0) return rows;
    rows.push(...chunk);
    // Advance by the rows actually returned. The server may cap a response below PAGE_ROWS; advancing by PAGE_ROWS
    // would skip the rows between the cap and PAGE_ROWS (silent loss of holds). Stop only on an empty page.
    from += chunk.length;
  }
}

/**
 * Purge: deletes buyer contacts captured before the window and clears the identity link on older sales.
 *
 * Legal hold: a sale with a refund, chargeback or reversal recorded inside the window keeps its contact and its identity
 * link. A chargeback can be filed for a period after settlement, so the sale is released only once its latest adjustment
 * has aged past the window. Returns the counts. Idempotent.
 */
export async function purgeExpiredBuyerData(now: Date = new Date()): Promise<{ contacts_deleted: number; order_links_cleared: number }> {
  const supabase = await requireStore();
  const days = GLOBAL.retention.buyer_contact_days;
  const cutoff = retentionCutoffIso(now, days);

  // PostgREST answers at most one page (1,000 rows by default on Supabase). Every read below pages to the end, so a
  // large window can never truncate the hold set: a dropped hold would purge a contact that the law says to keep.
  const heldRows = await fetchAllRows<{ provider: string; sale_id: string }>(
    (from, to) =>
      supabase
        .from("orders")
        .select("provider, sale_id")
        .in("event_type", [...ADJUSTMENT_EVENTS])
        .gte("occurred_at", cutoff)
        .order("provider")
        .order("sale_id")
        .range(from, to),
    "legal hold lookup",
  );
  const held = new Set(heldRows.map((r) => saleKey(r.provider, r.sale_id)));

  const contactRows = await fetchAllRows<{ provider: string; sale_id: string }>(
    (from, to) =>
      supabase
        .from("sale_contacts")
        .select("provider, sale_id")
        .lt("captured_at", cutoff)
        .order("provider")
        .order("sale_id")
        .range(from, to),
    "sale_contacts lookup",
  );

  let contactsDeleted = 0;
  for (const row of contactRows) {
    if (held.has(saleKey(row.provider, row.sale_id))) continue;
    const { count, error } = await supabase
      .from("sale_contacts")
      .delete({ count: "exact" })
      .eq("provider", row.provider)
      .eq("sale_id", row.sale_id);
    if (error) fail("sale_contacts purge", error.message);
    contactsDeleted += count ?? 0;
  }

  const linkRows = await fetchAllRows<{ provider: string; sale_id: string }>(
    (from, to) =>
      supabase
        .from("orders")
        .select("provider, sale_id")
        .lt("occurred_at", cutoff)
        .not("email_hash", "is", null)
        .order("provider")
        .order("sale_id")
        .range(from, to),
    "orders identity-link lookup",
  );

  const releasable = new Map<string, { provider: string; sale_id: string }>();
  for (const row of linkRows) {
    const key = saleKey(row.provider, row.sale_id);
    if (!held.has(key)) releasable.set(key, row);
  }

  let linksCleared = 0;
  for (const sale of releasable.values()) {
    const { count, error } = await supabase
      .from("orders")
      .update({ email_hash: null }, { count: "exact" })
      .eq("provider", sale.provider)
      .eq("sale_id", sale.sale_id)
      .lt("occurred_at", cutoff)
      .not("email_hash", "is", null);
    if (error) fail("orders identity-link purge", error.message);
    linksCleared += count ?? 0;
  }

  return { contacts_deleted: contactsDeleted, order_links_cleared: linksCleared };
}

/**
 * Expires pending erasure requests that are past their confirmation TTL or past the erasure deadline. Idempotent.
 */
export async function expireStaleErasureRequests(now: Date = new Date()): Promise<number> {
  const supabase = await requireStore();
  const nowIso = now.toISOString();
  const deadlineIso = retentionCutoffIso(now, GLOBAL.retention.erasure_deadline_days);
  const { count, error } = await supabase
    .from("erasure_requests")
    .update({ status: "expired" }, { count: "exact" })
    .eq("status", "pending")
    .or(`expires_at.lt.${nowIso},requested_at.lt.${deadlineIso}`);
  if (error) fail("erasure request expiry", error.message);
  return count ?? 0;
}

/**
 * Erasure of one buyer, identified by the SHA-256 of their normalised email (the same hash stored on the sale).
 *
 * Order per sale: the contact row goes first, the identity link last. A failure in between leaves the hash on the
 * order, so a retry finds the sale again and completes it. The function is idempotent.
 */
export async function eraseBuyerContact(emailHash: string): Promise<ErasureResult> {
  const supabase = await requireStore();
  const days = GLOBAL.retention.buyer_contact_days;

  const { data: sales, error: salesErr } = await supabase
    .from("orders")
    .select("provider, sale_id, occurred_at")
    .eq("email_hash", emailHash)
    .eq("event_type", "sale");
  if (salesErr) fail("sale lookup", salesErr.message);

  const result: ErasureResult = { erased_sales: 0, retained: [] };
  for (const sale of (sales ?? []) as Array<{ provider: string; sale_id: string; occurred_at: string }>) {
    const { data: adjustments, error: adjErr } = await supabase
      .from("orders")
      .select("occurred_at")
      .eq("provider", sale.provider)
      .eq("sale_id", sale.sale_id)
      .in("event_type", [...ADJUSTMENT_EVENTS]);
    if (adjErr) fail("refund lookup", adjErr.message);

    if (adjustments && adjustments.length > 0) {
      const { data: contact, error: contactReadErr } = await supabase
        .from("sale_contacts")
        .select("captured_at")
        .eq("provider", sale.provider)
        .eq("sale_id", sale.sale_id)
        .maybeSingle();
      if (contactReadErr) fail("contact lookup", contactReadErr.message);
      // The purge clears the contact by captured_at and each identity-linked order row by its own occurred_at. The sale is
      // fully released only when the latest of those dates has passed the window, so that date is the one reported.
      const anchors = [
        sale.occurred_at,
        ...((contact as { captured_at: string } | null) ? [(contact as { captured_at: string }).captured_at] : []),
        ...(adjustments as Array<{ occurred_at: string }>).map((row) => row.occurred_at),
      ];
      const latest = anchors.reduce((a, b) => (Date.parse(b) > Date.parse(a) ? b : a));
      result.retained.push({ reason: "refund_or_adjustment_on_record", until: addDaysIso(latest, days) });
      continue;
    }

    const { error: contactDelErr } = await supabase
      .from("sale_contacts")
      .delete()
      .eq("provider", sale.provider)
      .eq("sale_id", sale.sale_id);
    if (contactDelErr) fail("contact erasure", contactDelErr.message);

    const { error: linkErr } = await supabase
      .from("orders")
      .update({ email_hash: null })
      .eq("provider", sale.provider)
      .eq("sale_id", sale.sale_id)
      .eq("event_type", "sale");
    if (linkErr) fail("identity-link erasure", linkErr.message);

    result.erased_sales += 1;
  }
  return result;
}

/** Records a pending erasure request. Only the token's SHA-256 is stored; the token itself is never persisted. */
export async function createErasureRequest(emailHash: string, tokenHash: string, now: Date = new Date()): Promise<void> {
  const supabase = await requireStore();
  const expiresAt = new Date(now.getTime() + GLOBAL.retention.erasure_confirm_ttl_hours * HOUR_MS).toISOString();
  const { error } = await supabase
    .from("erasure_requests")
    .insert({ email_hash: emailHash, token_hash: tokenHash, expires_at: expiresAt });
  if (error) fail("erasure request insert", error.message);
}

/**
 * Confirms an erasure request by the token from the buyer's own link, then executes it at once.
 * A failure during erasure leaves the request pending, so the buyer's retry runs it again (idempotent).
 */
export async function confirmErasureRequest(tokenHash: string, now: Date = new Date()): Promise<ErasureConfirmation> {
  const supabase = await requireStore();
  const { data, error } = await supabase
    .from("erasure_requests")
    .select("id, email_hash, status, expires_at, result")
    .eq("token_hash", tokenHash)
    .maybeSingle();
  if (error) fail("erasure request lookup", error.message);
  if (!data) return { kind: "not_found" };

  const row = data as { id: string; email_hash: string; status: string; expires_at: string; result: ErasureResult | null };
  if (row.status === "completed" && row.result) return { kind: "completed", result: row.result };
  if (row.status !== "pending" || Date.parse(row.expires_at) <= now.getTime()) {
    if (row.status === "pending") {
      const { error: expireErr } = await supabase.from("erasure_requests").update({ status: "expired" }).eq("id", row.id);
      if (expireErr) fail("erasure request expiry", expireErr.message);
    }
    return { kind: "expired" };
  }

  const result = await eraseBuyerContact(row.email_hash);
  const nowIso = now.toISOString();
  const { error: completeErr } = await supabase
    .from("erasure_requests")
    .update({ status: "completed", confirmed_at: nowIso, completed_at: nowIso, result })
    .eq("id", row.id);
  if (completeErr) fail("erasure request completion", completeErr.message);
  return { kind: "completed", result };
}
