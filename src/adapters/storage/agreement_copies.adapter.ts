import type { SecondAgreementStore } from "../../domain/esign/agreement_files.ts";
import { ESIGN_CONFIG } from "../../config/esign.ts";
import { BuyerCopiesAdapter } from "./buyer_copies.adapter.ts";

const REQUIRED = ["R2_ACCOUNT_ID", "R2_AGREEMENTS_ACCESS_KEY_ID", "R2_AGREEMENTS_SECRET_ACCESS_KEY", "R2_AGREEMENTS_BUCKET_NAME"] as const;

/**
 * The second store of the signed agreements (ADR 0121): a private R2 bucket with a key of its own. Throws and names what is missing;
 * the key or the bucket of the books or of the buyers' copies is never tried instead. Only the class that talks to R2 is shared with the buyers' copies.
 */
export function getAgreementCopiesAdapter(env: Record<string, string | undefined> = process.env): SecondAgreementStore {
  const missing = REQUIRED.filter((name) => !env[name]?.trim());
  if (missing.length > 0) throw new Error(`the second store for signed agreements is not set up: ${missing.join(", ")} missing`);
  const [accountId, accessKeyId, secretAccessKey, bucket] = REQUIRED.map((name) => (env[name] as string).trim());
  return new BuyerCopiesAdapter({ accountId, accessKeyId, secretAccessKey, bucket, timeoutMs: () => ESIGN_CONFIG.storage_fetch_timeout_ms, name: "agreement copies", maxBytes: ESIGN_CONFIG.signed_pdf_max_bytes });
}
