import type { CopyStore } from "../../../payments/src/buyer_copy.ts";
import { readBody } from "../../../payments/src/release_bytes.ts";
import { WATERMARK_LIMITS } from "../../../payments/src/settings_registry.ts";
import { generateR2PresignedUrl, putR2ObjectIf } from "./r2.adapter.ts";

/** No copy is larger: the largest book any site may mark, and room for the mark. */
const MAX_COPY_BYTES = WATERMARK_LIMITS.max_source_mb.max * 2 * 1024 * 1024;

export interface BuyerCopiesConfig {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  /** Longest time (ms) of the next request, asked when it starts. */
  timeoutMs: () => number;
  /** What its errors call the store. The signed agreements use this class too (agreement_copies.adapter.ts). */
  name?: string;
  /** The largest file it reads. Without it, that of a buyer's copy. */
  maxBytes?: number;
}

/**
 * The private bucket for buyers' own copies (ADR 0104). It has no other store behind it: when a copy is missing, the shared book must
 * never take its place. The release adapters are not used for these addresses, because they look for a second store.
 */
export class BuyerCopiesAdapter implements CopyStore {
  constructor(private readonly config: BuyerCopiesConfig) {}

  private get name(): string {
    return this.config.name ?? "buyer copies";
  }

  private target(key: string) {
    const { accountId, accessKeyId, secretAccessKey, bucket } = this.config;
    return { endpoint: `https://${accountId}.r2.cloudflarestorage.com`, bucket, key, accessKeyId, secretAccessKey };
  }

  /** The signed address is a secret, so an error carries the method and the status only. */
  private async send(method: "GET" | "HEAD" | "DELETE", key: string): Promise<Response> {
    const url = generateR2PresignedUrl({ ...this.target(key), method });
    try {
      return await fetch(url, { method, redirect: "error", signal: AbortSignal.timeout(this.config.timeoutMs()) });
    } catch (err) {
      throw new Error(`${this.name}: ${method} failed: ${err instanceof Error ? err.name : "unknown error"}`);
    }
  }

  private refused(method: string, res: Response): Error {
    return new Error(`${this.name}: ${method} answered ${`${res.status} ${res.statusText}`.trim()}`);
  }

  async put(key: string, bytes: Uint8Array): Promise<"written" | "already_there"> {
    const result = await putR2ObjectIf({ ...this.target(key), body: bytes, contentType: "application/pdf", ifNoneMatch: "*", timeoutMs: this.config.timeoutMs() });
    if (result.status === "failed") throw new Error(`${this.name}: PUT failed: ${result.reason}`);
    return result.status === "written" ? "written" : "already_there";
  }

  async read(key: string): Promise<Uint8Array | null> {
    const res = await this.send("GET", key);
    if (!res.ok) await res.body?.cancel();
    if (res.status === 404) return null;
    if (!res.ok) throw this.refused("GET", res);
    return readBody(res, this.config.maxBytes ?? MAX_COPY_BYTES);
  }

  async exists(key: string): Promise<boolean> {
    const res = await this.send("HEAD", key);
    if (res.status === 404) return false;
    if (!res.ok) throw this.refused("HEAD", res);
    return true;
  }

  /** The store answers the same for an object that is not there, so this can be repeated. */
  async remove(key: string): Promise<void> {
    const res = await this.send("DELETE", key);
    await res.body?.cancel();
    if (!res.ok) throw this.refused("DELETE", res);
  }

  /** The address a buyer's browser downloads from. */
  downloadUrl(key: string, seconds: number): string {
    return generateR2PresignedUrl({ ...this.target(key), expiresInSeconds: seconds });
  }
}

const REQUIRED = ["R2_ACCOUNT_ID", "R2_COPIES_ACCESS_KEY_ID", "R2_COPIES_SECRET_ACCESS_KEY", "R2_COPIES_BUCKET_NAME"] as const;

/** Throws and names what is missing. The key of the release bucket is never tried instead: it can only read, and only the books. */
export function getBuyerCopiesAdapter(timeoutMs: () => number, env: Record<string, string | undefined> = process.env): BuyerCopiesAdapter {
  const missing = REQUIRED.filter((name) => !env[name]?.trim());
  if (missing.length > 0) throw new Error(`the store for buyer copies is not set up: ${missing.join(", ")} missing`);
  const [accountId, accessKeyId, secretAccessKey, bucket] = REQUIRED.map((name) => (env[name] as string).trim());
  return new BuyerCopiesAdapter({ accountId, accessKeyId, secretAccessKey, bucket, timeoutMs });
}
