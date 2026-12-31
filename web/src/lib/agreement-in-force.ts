import * as Sentry from "@sentry/nextjs";
import { getSupabaseAdmin } from "../../../payments/src/supabase_admin";
import { takeReportSlot } from "./download-faults";
import { toError } from "./error-reporting";

/** The refusals of revenue_agreement_state, as the database words them (launch-gate-sql-parity.test.ts compares). Test mode is expected and needs no report. */
export const AGREEMENT_REFUSAL = {
  testMode: "revenue agreement (C3) was signed in test mode",
  noEnvelope: "revenue agreement (C3) has no recorded envelope",
  noShare: "revenue agreement (C3) has no recorded share",
  otherPdf: "revenue agreement (C3) is not the one recorded for this book",
  otherShare: "creator terms do not match the signed revenue agreement (C3)",
} as const;

export interface AgreementRead {
  /** none: no signature on record. not_in_force: signed, but it opens no sale (for example with a test key). */
  agreement: "none" | "not_in_force" | "signed";
  error: Error | null;
}

/**
 * What the creator pages may say about the revenue agreement. A given C3 consent alone is not enough: the same database rule that checkout
 * and the launch check ask (revenue_agreement_state) decides whether it is in force. `hasC3` comes from portalConsentState. A signature without a recorded envelope
 * or share, for another PDF than the recorded one, or with another share than the one booked, means my own records are wrong: it is reported here, at most once a minute for each book in each server process, and the page still opens. Never throws.
 */
export async function readAgreement(hasC3: boolean, creatorId: string | null, productId: string): Promise<AgreementRead> {
  if (!hasC3) return { agreement: "none", error: null };
  try {
    const supabase = await getSupabaseAdmin();
    if (!supabase) throw new Error("SUPABASE_URL or SUPABASE_SECRET_KEY is not set");
    const { data, error } = await supabase.rpc("revenue_agreement_state", { p_creator_id: creatorId, p_product_id: productId });
    if (error) throw error;
    if (data === "accepted") return { agreement: "signed", error: null };
    // Anything but its known answers is a fault: read as a refusal, it would let the creator send a second contract.
    if (!Object.values<unknown>(AGREEMENT_REFUSAL).includes(data)) {
      throw new Error(`revenue_agreement_state gave no known answer: ${JSON.stringify(data)?.slice(0, 200)}`);
    }
    if (data !== AGREEMENT_REFUSAL.testMode) {
      console.error("[agreement] a given C3 consent is refused:", data);
      const slot = takeReportSlot(`agreement:${productId}`);
      if (slot.report) {
        Sentry.captureMessage(data, { level: "error", tags: { surface: "agreement", query: "revenue_agreement_state" }, extra: { creatorId, productId, suppressed: slot.suppressed } });
      }
    }
    return { agreement: "not_in_force", error: null };
  } catch (err) {
    return { agreement: "none", error: toError(err) };
  }
}
