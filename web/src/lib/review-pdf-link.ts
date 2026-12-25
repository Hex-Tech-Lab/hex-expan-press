import type { SupabaseClient } from "@supabase/supabase-js";
import { toError } from "./error-reporting";

const LINK_SECONDS = 3600;

/** A short-lived link to the creator's private book file (server side, under the caller's own rights). Never throws. */
export async function reviewPdfLink(supabase: Pick<SupabaseClient, "storage">, releasePath: string): Promise<{ url: string; error: null } | { url: null; error: Error }> {
  try {
    const { data, error } = await supabase.storage.from("review-pdfs").createSignedUrl(releasePath, LINK_SECONDS);
    if (data?.signedUrl) return { url: data.signedUrl, error: null };
    return { url: null, error: error ? toError(error) : new Error("storage returned neither a link nor an error") };
  } catch (thrown) {
    return { url: null, error: toError(thrown) };
  }
}
