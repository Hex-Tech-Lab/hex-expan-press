/**
 * Database target guard. Proves, before any client is built, that the Supabase URL and the secret key belong to the project
 * the environment expects. Two checks, both must pass:
 *   1. The URL host is exactly `<expected_ref>.supabase.co` (the expected ref is declared by the caller from the registry).
 *   2. The secret key is accepted by that project's auth health endpoint (200). A key from another project is rejected (401),
 *      so a URL and a key from different projects cannot pass.
 * A failure throws SupabaseTargetError with a named reason; callers must not catch it silently.
 */

export type SupabaseTargetReason =
  | "url_missing"
  | "url_not_https"
  | "url_ref_mismatch"
  | "url_not_origin"
  | "key_missing"
  | "key_rejected"
  | "health_unreachable"
  | "target_env_unset"
  | "target_env_unknown"
  | "expected_ref_unset";

export type DatabaseTargetName = "test" | "production";

/** Picks the expected project ref for the environment named by the selector env var. Pure; no network. Fails closed: an unset,
 *  unknown or empty selector refuses, so a missing setting can never fall through to the other project's ref. The env value is
 *  not echoed into the error, only its name. */
export function selectExpectedRef(opts: {
  envName: string;
  envValue: string | undefined;
  refs: { test: string; production: string };
}): string {
  const value = opts.envValue?.trim();
  if (!value) throw new SupabaseTargetError("target_env_unset", `${opts.envName} is not set; expected "test" or "production"`);
  if (value !== "test" && value !== "production") {
    throw new SupabaseTargetError("target_env_unknown", `${opts.envName} is not "test" or "production"`);
  }
  const ref = value === "test" ? opts.refs.test : opts.refs.production;
  if (!ref) throw new SupabaseTargetError("expected_ref_unset", `no expected project ref is declared for ${value}`);
  return ref;
}

export class SupabaseTargetError extends Error {
  readonly reason: SupabaseTargetReason;
  constructor(reason: SupabaseTargetReason, detail: string, options?: { cause?: unknown }) {
    super(`Supabase target check failed (${reason}): ${detail}`, options);
    this.name = "SupabaseTargetError";
    this.reason = reason;
  }
}

/** Checks the URL's host against the expected project ref. Pure; no network. Returns the normalised origin. */
export function checkUrlMatchesRef(url: string | undefined, expectedRef: string): string {
  if (!url) throw new SupabaseTargetError("url_missing", "SUPABASE_URL is not set");
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch (err) {
    console.error("[database-target] SUPABASE_URL is not a valid URL");
    throw new SupabaseTargetError("url_missing", "SUPABASE_URL is not a valid URL", { cause: err });
  }
  if (parsed.protocol !== "https:") throw new SupabaseTargetError("url_not_https", `protocol ${parsed.protocol} is not https`);
  // The health check runs against the origin, so a port or credentials would name a different endpoint than the one checked.
  // A path is allowed (callers append REST paths); a query or fragment is not part of a Supabase base URL.
  if (parsed.port || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new SupabaseTargetError("url_not_origin", "SUPABASE_URL must not carry a port, credentials, query or fragment");
  }
  if (parsed.hostname !== `${expectedRef}.supabase.co`) {
    throw new SupabaseTargetError("url_ref_mismatch", `host ${parsed.hostname} is not ${expectedRef}.supabase.co`);
  }
  return parsed.origin;
}

export type FetchLike = (input: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => Promise<{ status: number }>;

/** Proves the key is accepted by the project at `origin`. A key from another project returns 401 and is refused. */
export async function checkKeyAcceptedBy(origin: string, key: string | undefined, fetchImpl: FetchLike, timeoutMs: number): Promise<void> {
  if (!key) throw new SupabaseTargetError("key_missing", "SUPABASE_SECRET_KEY is not set");
  const signal = AbortSignal.timeout(timeoutMs);
  let status: number;
  try {
    ({ status } = await fetchImpl(`${origin}/auth/v1/health`, { headers: { apikey: key }, signal }));
  } catch (err) {
    console.error(`[database-target] health request failed: ${err instanceof Error ? err.name : "unknown error"}`);
    throw new SupabaseTargetError("health_unreachable", `health request failed: ${err instanceof Error ? err.name : "unknown error"}`, { cause: err });
  }
  // 401 Unauthorized and 403 Forbidden are the project refusing this key. Any other non-200 (for example 503 Service Unavailable)
  // means the project could not confirm the key, so it is reported as unreachable, not as a rejected key.
  if (status === 401 || status === 403) {
    throw new SupabaseTargetError("key_rejected", `health returned ${status}; the key is not accepted by this project`);
  }
  if (status !== 200) {
    throw new SupabaseTargetError("health_unreachable", `health returned ${status}; the project did not confirm the key`);
  }
}

/** The full check: URL matches the expected ref, then the key is accepted by that project. Returns the origin. */
export async function assertSupabaseTarget(opts: {
  url: string | undefined;
  key: string | undefined;
  expectedRef: string;
  fetchImpl: FetchLike;
  timeoutMs: number;
}): Promise<string> {
  const origin = checkUrlMatchesRef(opts.url, opts.expectedRef);
  await checkKeyAcceptedBy(origin, opts.key, opts.fetchImpl, opts.timeoutMs);
  return origin;
}
