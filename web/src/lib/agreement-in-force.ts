import { getSupabaseAdmin } from "../../../payments/src/supabase_admin";
import { toError } from "./error-reporting";

export interface AgreementRead {
  /** none: no signature on record. not_in_force: signed, but it opens no sale (for example with a test key). */
  agreement: "none" | "not_in_force" | "signed";
  error: Error | null;
}

/**
 * What the creator pages may say about the revenue agreement. A given C3 consent alone is not enough: the same database rule that checkout
 * and the launch check ask (revenue_agreement_state) decides whether it is in force. `hasC3` comes from portalConsentState. Never throws.
 */
export async function readAgreement(hasC3: boolean, creatorId: string | null, productId: string): Promise<AgreementRead> {
  if (!hasC3) return { agreement: "none", error: null };
  try {
    const supabase = await getSupabaseAdmin();
    if (!supabase) throw new Error("SUPABASE_URL or SUPABASE_SECRET_KEY is not set");
    const { data, error } = await supabase.rpc("revenue_agreement_state", { p_creator_id: creatorId, p_product_id: productId });
    if (error) throw error;
    // The function always answers with a text. Anything else is a fault, not an answer.
    if (typeof data !== "string") throw new Error("revenue_agreement_state gave no answer");
    return { agreement: data === "accepted" ? "signed" : "not_in_force", error: null };
  } catch (err) {
    return { agreement: "none", error: toError(err) };
  }
}
