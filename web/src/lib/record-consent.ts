import { getSupabaseAdmin } from "../../../payments/src/supabase_admin";

export interface CreatorConsent {
  p_product_id: string;
  p_kind: "C1_data_accuracy" | "C2_release_approval";
  p_decision: "given";
  p_text_version: string;
  p_document_sha256: string;
  p_typed_name: string;
  p_ip: string;
  p_user_agent: string;
  p_auth_provider: string;
  /** The person of the session from getVerifiedPortalSession, never a value from the form: the database takes the server's word for it. */
  p_user_id: string;
}

/**
 * Records a consent of a signed-in creator with the server's key. The database keeps the address and the browser only from the server
 * (migration 20270102090000), and still checks that the person belongs to the creator of the book.
 */
export async function recordConsent(consent: CreatorConsent): Promise<{ error: { message: string; code?: string } | null }> {
  const admin = await getSupabaseAdmin();
  if (!admin) return { error: { message: "consent not recorded: SUPABASE_URL or SUPABASE_SECRET_KEY is not set" } };
  return admin.rpc("submit_consent", consent);
}
