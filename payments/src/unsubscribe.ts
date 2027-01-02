/**
 * The unsubscribe link of news and offers (ADR 0124). Every such email carries it in its text and in its headers; no such email is sent yet.
 * The link names the buyer by the same one-way hash the orders hold. It needs no secret, so it works for as long as the email exists: who
 * knows an address could unsubscribe it, and nothing else.
 */
import { getSupabaseAdmin } from "./supabase_admin.ts";
import { dbFault } from "./db_fault.ts";
import { hashEmail } from "./provider.ts";
import { buyerLinkOrigin, GLOBAL } from "./settings_registry.ts";

export const EMAIL_HASH_RE = /^[0-9a-f]{64}$/;

/** Throws on a sandbox without an address of its own, as the download link does: such an email must not go out. */
export function unsubscribeUrl(buyerEmail: string): string {
  const origin = buyerLinkOrigin();
  if (!origin) throw new Error("unsubscribe: this deployment has no origin for links to buyers");
  return `${origin}/books/unsubscribe/${hashEmail(buyerEmail)}`;
}

/** The headers that let a mail program show its own unsubscribe button (RFC 2369 and RFC 8058). */
export const unsubscribeHeaders = (buyerEmail: string): Record<string, string> => ({
  "List-Unsubscribe": `<${unsubscribeUrl(buyerEmail)}>`,
  "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
});

/** Stores that this buyer wants no news and offers. Throws when that is not certain. */
export async function recordUnsubscribe(emailHash: string): Promise<void> {
  const supabase = await getSupabaseAdmin();
  if (!supabase) throw new Error("unsubscribe: no database client");
  const { error } = await supabase
    .rpc("record_marketing_optout", { p_email_hash: emailHash })
    .abortSignal(AbortSignal.timeout(GLOBAL.payments.buyer_db_read_timeout_ms));
  if (error) throw new Error(`unsubscribe: ${dbFault(error)}`);
}
