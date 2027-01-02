/**
 * What this site lacks to book a paid sale and send the book. Asked before a buyer is sent to the payment provider: without it, a missing or
 * malformed setting shows only after the money is taken. It looks at the settings only. It calls no service, so a wrong key that looks
 * right is not seen here.
 */
import { isRedisRestUsable } from "../../src/infrastructure/redis/redis.client.ts";
import { loadDeliveryLinkKey } from "./delivery_link_crypto.ts";
import { isOnSendingDomain } from "./email.ts";
import { buyerLinkOrigin, GLOBAL, isMoneyPath } from "./settings_registry.ts";

/** Every gap at once, by name and never with a value. Empty on a developer's computer, where no real sale is made. */
export function deliveryGaps(): string[] {
  if (!isMoneyPath()) return [];
  const gaps: string[] = [];
  // withIdempotencyLock refuses every payment notice without it.
  if (!isRedisRestUsable()) gaps.push("the Redis address or token is missing or malformed");
  try {
    loadDeliveryLinkKey();
  } catch (err) {
    console.error("[delivery-gaps]", err instanceof Error ? err.name : "unknown");
    gaps.push(`${GLOBAL.delivery.link_key_env} is missing or is no 32-byte key`);
  }
  for (const name of ["RESEND_API_KEY", "DUB_API_KEY"]) {
    if (!process.env[name]?.trim()) gaps.push(`${name} is not set`);
  }
  if (!isOnSendingDomain(process.env.EMAIL_FROM || GLOBAL.email.sender)) gaps.push("the sender of our emails is not on our sending domain");
  if (buyerLinkOrigin() === null) gaps.push("DELIVERY_DOWNLOAD_ORIGIN does not name this site");
  return gaps;
}
