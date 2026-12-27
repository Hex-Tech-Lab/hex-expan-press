import { createHash, createHmac } from "node:crypto";
import type { StoragePort } from "../../domain/storage/storage.port";
import { GLOBAL, isMoneyPath } from "../../../payments/src/settings_registry";
import { releaseKeyFingerprint } from "../../../payments/src/release_key";
import { reportPaymentFault, type PaymentFaultContext } from "../../infrastructure/fault_reporter";

export interface R2Config {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  endpoint?: string;
  region?: string;
  /** @deprecated Cloudflare rejects S3 presigned URLs on custom domains; ignored */
  publicDomain?: string;
  fetchImpl?: typeof fetch;
  /**
   * Returns the current Supabase source ETag for the path, or null if unknown. Not asked for a copy without a marker, which is
   * never served, nor for an address with a SHA-256. Any other R2 copy is served only when its stored source-ETag marker equals
   * this value; otherwise the adapter returns null.
   */
  resolveSourceEtag: (path: string) => Promise<string | null>;
}

function rfc3986(str: string): string {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

function sha256Hex(data: string): string {
  return createHash("sha256").update(data, "utf8").digest("hex");
}

/**
 * Derives the AWS SigV4 signing key for a given date, region, and service.
 */
export function deriveSigningKey(
  secretAccessKey: string,
  dateStamp: string,
  region: string,
  service: string = "s3",
): Buffer {
  const kDate = hmac("AWS4" + secretAccessKey, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  return hmac(kService, "aws4_request");
}

/**
 * SigV4 canonical headers. The host is always signed. Extra headers (write preconditions,
 * x-amz-meta-*) are signed as well, so R2 authenticates them and they cannot be altered in transit.
 */
function canonicalHeaderBlock(
  host: string,
  extraHeaders: Record<string, string>,
): { canonicalHeaders: string; signedHeaders: string } {
  const entries: Array<[string, string]> = [["host", host.toLowerCase()]];
  for (const [name, value] of Object.entries(extraHeaders)) {
    entries.push([name.toLowerCase(), value.trim()]);
  }
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return {
    canonicalHeaders: entries.map(([name, value]) => `${name}:${value}\n`).join(""),
    signedHeaders: entries.map(([name]) => name).join(";"),
  };
}

export function buildCanonicalRequest(
  method: string,
  canonicalUri: string,
  canonicalQueryString: string,
  host: string,
  extraHeaders: Record<string, string> = {},
): { canonicalRequest: string; signedHeaders: string } {
  const { canonicalHeaders, signedHeaders } = canonicalHeaderBlock(host, extraHeaders);
  const payloadHash = "UNSIGNED-PAYLOAD";

  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQueryString,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  return { canonicalRequest, signedHeaders };
}

export interface GeneratePresignedUrlOptions {
  endpoint: string;
  bucket: string;
  key: string;
  accessKeyId: string;
  secretAccessKey: string;
  region?: string;
  expiresInSeconds?: number;
  date?: Date;
  /** @deprecated Cloudflare rejects S3 presigned URLs on custom domains; ignored */
  publicDomain?: string;
  method?: string;
  /** Headers the caller will send unchanged; they are signed so R2 authenticates them. */
  signHeaders?: Record<string, string>;
}

/**
 * Generates an AWS SigV4 Presigned URL for Cloudflare R2 / S3-compatible storage.
 * Always signs and returns URLs using the S3 API endpoint's host (<accountid>.r2.cloudflarestorage.com).
 * Runs in pure Node.js (node:crypto) with 0 third-party dependencies.
 */
export function generateR2PresignedUrl(options: GeneratePresignedUrlOptions): string {
  const {
    endpoint,
    bucket,
    key,
    accessKeyId,
    secretAccessKey,
    region = "auto",
    expiresInSeconds = 300,
    date = new Date(),
    method = "GET",
    signHeaders = {},
  } = options;

  const url = new URL(endpoint);
  // Always use the S3 API endpoint host (Cloudflare rejects S3 presigned URLs on custom domains).
  const host = url.host;

  // Clean key and build canonical URI (RFC 3986 encoded segments)
  const cleanKey = key.replace(/^\/+/, "");
  const bucketSegment = rfc3986(bucket);
  const keySegments = cleanKey.split("/").map(rfc3986).join("/");
  const canonicalUri = `/${bucketSegment}/${keySegments}`;

  // Timestamps
  const pad = (n: number) => n.toString().padStart(2, "0");
  const y = date.getUTCFullYear();
  const m = pad(date.getUTCMonth() + 1);
  const d = pad(date.getUTCDate());
  const hh = pad(date.getUTCHours());
  const mm = pad(date.getUTCMinutes());
  const ss = pad(date.getUTCSeconds());
  const amzDate = `${y}${m}${d}T${hh}${mm}${ss}Z`;
  const dateStamp = `${y}${m}${d}`;

  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;

  const queryParams: Record<string, string> = {
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": `${accessKeyId}/${credentialScope}`,
    "X-Amz-Date": amzDate,
    "X-Amz-Expires": expiresInSeconds.toString(),
    "X-Amz-SignedHeaders": canonicalHeaderBlock(host, signHeaders).signedHeaders,
  };

  const sortedParamKeys = Object.keys(queryParams).sort();
  const canonicalQueryString = sortedParamKeys
    .map((k) => `${rfc3986(k)}=${rfc3986(queryParams[k])}`)
    .join("&");

  const { canonicalRequest } = buildCanonicalRequest(
    method,
    canonicalUri,
    canonicalQueryString,
    host,
    signHeaders,
  );

  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const kSigning = deriveSigningKey(secretAccessKey, dateStamp, region);
  const signature = createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");

  const scheme = url.protocol || "https:";
  return `${scheme}//${host}${canonicalUri}?${canonicalQueryString}&X-Amz-Signature=${signature}`;
}

export interface HeadR2ObjectOptions {
  endpoint: string;
  bucket: string;
  key: string;
  accessKeyId: string;
  secretAccessKey: string;
  region?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/** Header carrying the source ETag recorded when the object was written (metadata key `supabase-etag`). */
export const SOURCE_ETAG_HEADER = "x-amz-meta-supabase-etag";

export interface StatR2ObjectResult {
  exists: boolean;
  /** R2's own ETag for the stored bytes. The If-Match precondition for a refresh. */
  etag?: string;
  /** Source ETag stored with the object. Absent on objects written before the freshness contract. */
  sourceEtag?: string;
}

/**
 * Reads an object's state in Cloudflare R2 with a bounded signed HEAD request.
 * Returns exists:false ONLY on confirmed absence (404). Any other non-2xx status,
 * network error, or timeout throws, so callers never treat an inconclusive read as absence.
 */
export async function statR2Object(options: HeadR2ObjectOptions): Promise<StatR2ObjectResult> {
  const {
    endpoint,
    bucket,
    key,
    accessKeyId,
    secretAccessKey,
    region = "auto",
    fetchImpl = fetch,
    timeoutMs = 5000,
  } = options;

  const parsedUrl = new URL(endpoint);
  if (parsedUrl.protocol === "http:" && process.env.R2_ALLOW_INSECURE_HTTP !== "true") {
    throw new Error(`[r2-storage] Insecure HTTP endpoint rejected: ${endpoint}`);
  }

  const headUrl = generateR2PresignedUrl({
    endpoint,
    bucket,
    key,
    accessKeyId,
    secretAccessKey,
    region,
    expiresInSeconds: 60,
    method: "HEAD",
  });

  const res = await fetchImpl(headUrl, {
    method: "HEAD",
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (res.status === 404) {
    return { exists: false };
  }

  if (!res.ok) {
    throw new Error(`[r2-storage] HEAD object returned status ${res.status}`);
  }

  return {
    exists: true,
    etag: res.headers.get("etag") ?? undefined,
    sourceEtag: res.headers.get(SOURCE_ETAG_HEADER) ?? undefined,
  };
}

/** Boolean view of statR2Object: true on 2xx, false only on confirmed 404, throws otherwise. */
export async function headR2Object(options: HeadR2ObjectOptions): Promise<boolean> {
  return (await statR2Object(options)).exists;
}

export interface PutR2ObjectOptions {
  endpoint: string;
  bucket: string;
  key: string;
  accessKeyId: string;
  secretAccessKey: string;
  region?: string;
  body: Buffer | Uint8Array | string;
  contentType?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/**
 * Uploads an object to Cloudflare R2 using a signed PUT request.
 * Returns true if the upload succeeded (2xx), false otherwise.
 * Throws on an insecure endpoint. Returns false for a malformed endpoint.
 */
export async function putR2Object(options: PutR2ObjectOptions): Promise<boolean> {
  const {
    endpoint,
    bucket,
    key,
    accessKeyId,
    secretAccessKey,
    region = "auto",
    body,
    contentType = "application/octet-stream",
    fetchImpl = fetch,
    timeoutMs = 30000,
  } = options;

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(endpoint);
  } catch (err) {
    console.warn(`[r2-storage] PUT object failed:`, err instanceof Error ? err.message : err);
    return false;
  }
  if (parsedUrl.protocol === "http:" && process.env.R2_ALLOW_INSECURE_HTTP !== "true") {
    throw new Error(`[r2-storage] Insecure HTTP endpoint rejected: ${endpoint}`);
  }

  try {
    const putUrl = generateR2PresignedUrl({
      endpoint,
      bucket,
      key,
      accessKeyId,
      secretAccessKey,
      region,
      expiresInSeconds: 300,
      method: "PUT",
    });

    const res = await fetchImpl(putUrl, {
      method: "PUT",
      redirect: "error",
      headers: {
        "Content-Type": contentType,
      },
      body: (body instanceof Uint8Array ? body : typeof body === "string" ? body : Buffer.from(body)) as unknown as BodyInit,
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
      console.warn(`[r2-storage] PUT object returned status ${res.status}`);
      return false;
    }

    return true;
  } catch (err) {
    console.warn(`[r2-storage] PUT object failed:`, err instanceof Error ? err.message : err);
    return false;
  }
}

export interface PutR2ObjectIfOptions extends PutR2ObjectOptions {
  /** Stored as x-amz-meta-<name> headers. Signed. */
  metadata?: Record<string, string>;
  /** Write only if the stored object's ETag equals this value (refresh). */
  ifMatch?: string;
  /** Write only if no object exists at the key ("*" for create-once). */
  ifNoneMatch?: "*";
}

export type PutR2ObjectResult =
  | { status: "written" }
  | { status: "precondition_failed" }
  | { status: "failed"; reason: string };

/**
 * Conditional signed PUT. R2 is documented to evaluate If-Match / If-None-Match against the committed
 * object, so a write based on a stale read fails with 412 instead of silently overwriting. Live-verified 2026-10-29
 * on a scratch bucket in the same account (ADR 0063).
 * Throws on an insecure endpoint (same guard as putR2Object); any other failure is returned.
 */
export async function putR2ObjectIf(options: PutR2ObjectIfOptions): Promise<PutR2ObjectResult> {
  const {
    endpoint,
    bucket,
    key,
    accessKeyId,
    secretAccessKey,
    region = "auto",
    body,
    contentType = "application/octet-stream",
    fetchImpl = fetch,
    timeoutMs = 30000,
    metadata = {},
    ifMatch,
    ifNoneMatch,
  } = options;

  // Exactly one precondition. Neither set would be an unconditional overwrite, which is the failure this write exists to prevent.
  if ((ifMatch === undefined) === (ifNoneMatch === undefined)) {
    return { status: "failed", reason: "exactly one of ifMatch or ifNoneMatch is required" };
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(endpoint);
  } catch (err) {
    return { status: "failed", reason: err instanceof Error ? err.message : String(err) };
  }
  if (parsedUrl.protocol === "http:" && process.env.R2_ALLOW_INSECURE_HTTP !== "true") {
    throw new Error(`[r2-storage] Insecure HTTP endpoint rejected: ${endpoint}`);
  }

  const conditionalHeaders: Record<string, string> = {};
  for (const [name, value] of Object.entries(metadata)) {
    conditionalHeaders[`x-amz-meta-${name.toLowerCase()}`] = value;
  }
  if (ifMatch !== undefined) conditionalHeaders["if-match"] = ifMatch;
  if (ifNoneMatch !== undefined) conditionalHeaders["if-none-match"] = ifNoneMatch;

  try {
    const putUrl = generateR2PresignedUrl({
      endpoint,
      bucket,
      key,
      accessKeyId,
      secretAccessKey,
      region,
      expiresInSeconds: 300,
      method: "PUT",
      signHeaders: conditionalHeaders,
    });

    const res = await fetchImpl(putUrl, {
      method: "PUT",
      redirect: "error",
      headers: {
        "Content-Type": contentType,
        ...conditionalHeaders,
      },
      body: (body instanceof Uint8Array ? body : typeof body === "string" ? body : Buffer.from(body)) as unknown as BodyInit,
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (res.status === 412) {
      return { status: "precondition_failed" };
    }
    if (!res.ok) {
      return { status: "failed", reason: `PUT object returned status ${res.status}` };
    }
    return { status: "written" };
  } catch (err) {
    // The signed address lets anybody who reads it write to the bucket until it expires, and a reason ends in a log.
    return { status: "failed", reason: (err instanceof Error ? err.message : String(err)).replaceAll(/https?:\/\/\S+/g, "[address]") };
  }
}

/** Report options for one download that R2 does not serve. The buyer still gets the file, so it is a warning. A missing or stale
 *  copy is reported each time, because it stays that way until someone syncs it (ADR 0089); an outage of a store at most once a minute for
 *  each file (web/src/lib/public-report-limit.ts). */
function r2Skipped(why: string, file?: string): PaymentFaultContext {
  return { area: "delivery-storage", level: "warning", tags: { path: why }, extra: file === undefined ? undefined : { file } };
}

/**
 * Storage adapter implementing 0% egress delivery via Cloudflare R2 presigned URLs.
 */
export class R2StorageAdapter implements StoragePort {
  private readonly accountId: string;
  private readonly accessKeyId: string;
  private readonly secretAccessKey: string;
  private readonly bucket: string;
  private readonly endpoint: string;
  private readonly region: string;
  private readonly fetchImpl: typeof fetch;
  private readonly resolveSourceEtag: (path: string) => Promise<string | null>;

  constructor(config: R2Config) {
    this.accountId = config.accountId;
    this.accessKeyId = config.accessKeyId;
    this.secretAccessKey = config.secretAccessKey;
    this.bucket = config.bucket;
    this.endpoint = config.endpoint || `https://${this.accountId}.r2.cloudflarestorage.com`;
    this.region = config.region || "auto";
    this.fetchImpl = config.fetchImpl || fetch;
    this.resolveSourceEtag = config.resolveSourceEtag;
  }

  async hasObject(path: string): Promise<boolean> {
    return headR2Object({
      endpoint: this.endpoint,
      bucket: this.bucket,
      key: path,
      accessKeyId: this.accessKeyId,
      secretAccessKey: this.secretAccessKey,
      region: this.region,
      fetchImpl: this.fetchImpl,
    });
  }

  async createSignedDownloadUrl(
    path: string,
    expiresInSeconds: number,
    signal?: AbortSignal,
  ): Promise<string | null> {
    try {
      const stat = await statR2Object({
        endpoint: this.endpoint,
        bucket: this.bucket,
        key: path,
        accessKeyId: this.accessKeyId,
        secretAccessKey: this.secretAccessKey,
        region: this.region,
        fetchImpl: this.fetchImpl,
      });
      if (signal?.aborted) return null;
      if (!stat.exists) {
        reportPaymentFault(new Error("R2 has no copy of the file; no R2 link given"), r2Skipped("r2_copy_missing", path));
        return null;
      }

      // The address names the file's SHA-256, and the sync writes only bytes with that SHA-256 there and marks them. A marked copy is
      // therefore the approved file whatever the source holds now. Falling back because the source differs would serve the replaced file.
      // Something else wrote a copy without a marker, so it is never served.
      if (!stat.sourceEtag) {
        reportPaymentFault(new Error("R2 object has no source ETag marker (legacy write); no R2 link given"), r2Skipped("r2_copy_unmarked", path));
        return null;
      }
      if (releaseKeyFingerprint(path)) return this.presign(path, expiresInSeconds);

      // Read the source only after the HEAD completes. A listing started before the HEAD could match a marker that was
      // written from an older source, and sign a stale copy. Read afterwards, a source change always shows as a mismatch.
      const sourceEtag = await this.resolveSourceEtag(path);
      if (signal?.aborted) return null;
      if (!sourceEtag || stat.sourceEtag !== sourceEtag) {
        if (!sourceEtag) {
          reportPaymentFault(new Error("source ETag unknown; no R2 link given"), r2Skipped("source_etag_unknown", path));
        } else {
          reportPaymentFault(new Error("R2 copy is stale: stored marker differs from the source; no R2 link given"), r2Skipped("r2_copy_stale", path));
        }
        return null;
      }

      return this.presign(path, expiresInSeconds);
    } catch (err) {
      if (signal?.aborted) return null;
      const message = err instanceof Error ? err.message : String(err);
      reportPaymentFault(new Error(`Checking or signing the R2 copy failed: ${message}; no R2 link given`, { cause: err }), r2Skipped("r2_unavailable", path));
      return null;
    }
  }

  private presign(path: string, expiresInSeconds: number): string {
    return generateR2PresignedUrl({
      endpoint: this.endpoint,
      bucket: this.bucket,
      key: path,
      accessKeyId: this.accessKeyId,
      secretAccessKey: this.secretAccessKey,
      region: this.region,
      expiresInSeconds,
      date: new Date(),
    });
  }
}

export interface SupabaseStorageAdmin {
  storage: {
    from: (bucket: string) => {
      createSignedUrl: (path: string, expiresIn: number) => Promise<{
        data: { signedUrl: string } | null;
        error: { message?: string } | null;
      }>;
      list: (
        path: string,
        options?: { search?: string; limit?: number },
        parameters?: { signal?: AbortSignal },
      ) => Promise<{
        data: Array<{ name: string; metadata?: Record<string, unknown> | null }> | null;
        error: { message?: string } | null;
      }>;
    };
  };
}

/** Bound on the source listing. The buyer download path awaits it, so a hung listing must not hold the request. */
export const SOURCE_LISTING_TIMEOUT_MS = 5000;

/**
 * Reads the current source ETag of a Supabase Storage object from its listing metadata.
 * Matches the name exactly (the listing `search` is a prefix match). Returns null when the object or its eTag is absent.
 * Throws when the listing fails or exceeds SOURCE_LISTING_TIMEOUT_MS: the adapter reports the reason and serves the fallback.
 */
export async function resolveSupabaseSourceEtag(
  sbAdmin: SupabaseStorageAdmin,
  bucket: string,
  path: string,
): Promise<string | null> {
  const slash = path.lastIndexOf("/");
  const directory = slash === -1 ? "" : path.slice(0, slash);
  const name = path.slice(slash + 1);
  // Abort the request on timeout, not just stop waiting for it: a hung listing must not keep running in the background.
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // Rejected before the abort, whose own error would hide that this was the time limit.
      reject(new Error(`source listing exceeded ${SOURCE_LISTING_TIMEOUT_MS} ms`));
      controller.abort();
    }, SOURCE_LISTING_TIMEOUT_MS);
  });
  try {
    const listing = sbAdmin.storage.from(bucket).list(directory, { search: name, limit: 100 }, { signal: controller.signal });
    const { data, error } = await Promise.race([listing, timeout]);
    if (error) throw new Error(`source listing failed: ${error.message || "unknown error"}`, { cause: error });
    const item = data?.find((entry) => entry.name === name);
    const eTag = item?.metadata?.eTag;
    return typeof eTag === "string" ? eTag : null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Storage adapter targeting Supabase Storage (fallback path when R2 is unconfigured).
 */
export class SupabaseStorageAdapter implements StoragePort {
  constructor(
    private readonly sbAdmin: SupabaseStorageAdmin,
    private readonly bucket: string,
  ) {}

  async createSignedDownloadUrl(path: string, expiresInSeconds: number): Promise<string | null> {
    try {
      const { data, error } = await this.sbAdmin.storage.from(this.bucket).createSignedUrl(path, expiresInSeconds);
      if (data?.signedUrl) return data.signedUrl;
      return this.unavailable(path, error?.message ?? "storage returned neither a link nor an error", error);
    } catch (err) {
      return this.unavailable(path, err instanceof Error ? err.message : String(err), err);
    }
  }

  /** The last store failed, so the buyer gets no file: an error, with the reason storage gave. */
  private unavailable(path: string, why: string, cause: unknown): null {
    reportPaymentFault(new Error(`The Supabase copy could not be linked: ${why}`, { cause }), {
      area: "delivery-storage",
      level: "error",
      tags: { path: "supabase_link_failed" },
      extra: { file: path },
    });
    return null;
  }
}

/**
 * Composite storage adapter that attempts primary storage first, falling back to secondary storage
 * if the primary adapter returns null (e.g. object missing in R2 or URL generation failure) or does not answer in time.
 */
export class CompositeStorageAdapter implements StoragePort {
  constructor(
    private readonly primary: StoragePort,
    private readonly fallback: StoragePort,
  ) {}

  async createSignedDownloadUrl(path: string, expiresInSeconds: number): Promise<string | null> {
    // The buyer waits at most payments.buyer_db_read_timeout_ms for both. Half goes to the primary, so a hung R2 still leaves the
    // fallback its turn. A primary that answers later is ignored and told to stay quiet: signing changes nothing.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limitMs = GLOBAL.payments.buyer_db_read_timeout_ms / 2;
    const tooLate = new AbortController();
    const limit = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), limitMs);
    });
    const outcome = await Promise.race([this.primary.createSignedDownloadUrl(path, expiresInSeconds, tooLate.signal), limit]).finally(() => clearTimeout(timer));
    if (outcome && outcome !== "timeout") return outcome;
    // A primary that answers null has reported its own reason.
    if (outcome === "timeout") {
      tooLate.abort();
      reportPaymentFault(new Error(`R2 did not answer within ${limitMs} ms; serving the Supabase copy`), r2Skipped("r2_timeout", path));
    }
    return this.fallback.createSignedDownloadUrl(path, expiresInSeconds);
  }
}

export interface DeliveryStorageOptions {
  bucket?: string;
  forceR2?: boolean;
}

/** The R2 half of the delivery storage, or null when R2 is not configured. It signs a marked copy whose address holds its SHA-256, and
 *  any other copy only while it matches the source file. */
export function getR2StorageAdapter(sbAdmin: SupabaseStorageAdmin, bucket: string = GLOBAL.delivery.bucket): R2StorageAdapter | null {
  const accountId = process.env.R2_ACCOUNT_ID || process.env.CLOUDFLARE_ACCOUNT_ID;
  const accessKeyId = process.env.R2_ACCESS_KEY_ID || process.env.CLOUDFLARE_R2_ACCESS_KEY_ID;
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY || process.env.CLOUDFLARE_R2_SECRET_ACCESS_KEY;
  const r2Bucket = process.env.R2_BUCKET_NAME || process.env.CLOUDFLARE_R2_BUCKET;
  if (!accountId || !accessKeyId || !secretAccessKey || !r2Bucket) return null;
  return new R2StorageAdapter({
    accountId,
    accessKeyId,
    secretAccessKey,
    bucket: r2Bucket,
    endpoint: process.env.R2_ENDPOINT,
    region: process.env.R2_REGION,
    resolveSourceEtag: (p) => resolveSupabaseSourceEtag(sbAdmin, bucket, p),
  });
}

/**
 * Factory for the delivery storage adapter.
 * Prefers Cloudflare R2 when credentials (R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY)
 * and an explicit R2_BUCKET_NAME are present, providing 0% egress delivery fees.
 * Falls back to Supabase Storage if R2 is unconfigured or unreachable, if it has no copy, or if a copy without a SHA-256 in its address
 * is not provably current.
 */
export function getDeliveryStorageAdapter(
  sbAdmin: SupabaseStorageAdmin,
  bucket: string = GLOBAL.delivery.bucket,
): StoragePort {
  const fallback = new SupabaseStorageAdapter(sbAdmin, bucket);
  const r2 = getR2StorageAdapter(sbAdmin, bucket);
  if (r2) return new CompositeStorageAdapter(r2, fallback);

  // R2 credentials or bucket unset: every download comes from Supabase Storage. On a deployment that is a configuration fault.
  if (isMoneyPath()) {
    reportPaymentFault(new Error("R2 is not configured; serving the Supabase copy"), r2Skipped("r2_not_configured"));
  }
  return fallback;
}
