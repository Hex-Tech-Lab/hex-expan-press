/**
 * Rate limit for public erasure requests: the official @upstash/ratelimit sliding window over the Upstash Redis REST
 * client (@upstash/redis). Limit, window and key prefix come from the settings registry.
 *
 * The client identity is a SHA-256 of the audit IP from the repo helper (web/src/lib/client-ip.ts), so the raw IP is never
 * stored or logged, and a spoofed forwarding header does not reset the window. A request with no usable address shares
 * the fallback bucket, the stricter outcome.
 */
import { Ratelimit } from "@upstash/ratelimit";
import { Redis } from "@upstash/redis";
import { redisRestEnv } from "../../../../src/infrastructure/redis/redis.client";
import { tokenHash } from "../../../../payments/src/delivery";
import { clientIp } from "../client-ip";
import { GLOBAL } from "../../../../payments/src/settings_registry";

let limiter: Ratelimit | null = null;

function getLimiter(): Ratelimit {
  if (limiter) return limiter;
  const { url, token } = redisRestEnv();
  if (!url || !token) throw new Error("privacy request limiter: Upstash Redis REST credentials are not configured");
  limiter = new Ratelimit({
    redis: new Redis({ url, token }),
    limiter: Ratelimit.slidingWindow(GLOBAL.retention.erasure_request_limit, `${GLOBAL.retention.erasure_request_window_seconds} s`),
    prefix: `${GLOBAL.project.redis_key_prefix}privacy-erasure`,
  });
  return limiter;
}

/** The limiter key for a request: a hash of the first forwarded address. */
export function clientKey(headers: Headers): string {
  return tokenHash(clientIp(headers));
}

/** Counts this request. success is false when the client is over the limit; retryAfterSeconds is when it may try again. */
export async function checkErasureRequestLimit(key: string): Promise<{ success: boolean; retryAfterSeconds: number }> {
  const { success, reset } = await getLimiter().limit(key);
  return { success, retryAfterSeconds: Math.max(1, Math.ceil((reset - Date.now()) / 1000)) };
}
