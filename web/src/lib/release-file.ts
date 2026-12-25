import { createHash } from "node:crypto";
import { GLOBAL } from "../../../payments/src/settings_registry";
import { getSupabaseAdmin } from "../../../payments/src/supabase_admin";
import { toError } from "./error-reporting";

/*
 * The release file a creator reads and approves: the same stored file that the buyer's copy is made from. Its bucket has no access for
 * signed-in users, so the server opens it. Pass only a path read from the creator's own product (row level security decides that read).
 */

const LINK_SECONDS = 3600;

async function releaseBucket() {
  const admin = await getSupabaseAdmin();
  if (!admin) throw new Error("release file: the service-role client is not configured");
  return admin.storage.from(GLOBAL.delivery.bucket);
}

/** A short-lived link to the file. Never throws. */
export async function releaseFileLink(releasePath: string): Promise<{ url: string; error: null } | { url: null; error: Error }> {
  try {
    const { data, error } = await (await releaseBucket()).createSignedUrl(releasePath, LINK_SECONDS);
    if (data?.signedUrl) return { url: data.signedUrl, error: null };
    return { url: null, error: error ? toError(error) : new Error("storage returned neither a link nor an error") };
  } catch (thrown) {
    return { url: null, error: toError(thrown) };
  }
}

/** The SHA-256 of the stored bytes, read as a stream so that a large file does not fill the memory. Never throws. */
export async function releaseFileSha256(releasePath: string): Promise<{ sha256: string; error: null } | { sha256: null; error: Error }> {
  try {
    const { data, error } = await (await releaseBucket()).download(releasePath).asStream();
    if (!data) return { sha256: null, error: error ? toError(error) : new Error("storage returned neither a file nor an error") };
    const hash = createHash("sha256");
    for await (const chunk of data as AsyncIterable<Uint8Array>) hash.update(chunk);
    return { sha256: hash.digest("hex"), error: null };
  } catch (thrown) {
    return { sha256: null, error: toError(thrown) };
  }
}
