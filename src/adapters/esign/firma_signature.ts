import crypto from "node:crypto";

/**
 * Firma webhook signature (docs.firma.dev/guides/webhooks, read 2026-12-24).
 * Header: `t=<unix seconds>,v1=<64 hex>`. The digest is HMAC-SHA256 over `<t>.<raw body>`; the key is the secret as shown
 * (not hex-decoded). For 7 days after a secret change Firma also sends `X-Firma-Signature-Old`, made with the previous secret
 * and with its own `t`. One secret is configured here, so whichever header matches it proves the sender.
 */
export type FirmaSignatureVerdict = "valid" | "stale" | "invalid";

type HeaderValue = string | string[] | undefined;

/** `signedT` is the timestamp exactly as sent, because the digest covers those characters; `seconds` is its value. */
function parseHeader(header: HeaderValue): { signedT: string; seconds: number; v1: string } | null {
  if (typeof header !== "string") return null;
  // Whole-string match: a repeated part, an extra part or trailing junk is refused, never half-read.
  const match = /^t=(\d{1,12}),\s*v1=([0-9a-f]{64})$/i.exec(header.trim());
  if (!match) return null;
  const seconds = Number.parseInt(match[1], 10);
  return Number.isSafeInteger(seconds) ? { signedT: match[1], seconds, v1: match[2] } : null;
}

function verifyOne(body: string, header: HeaderValue, secret: string, nowSeconds: number, toleranceSeconds: number): FirmaSignatureVerdict {
  const parsed = parseHeader(header);
  if (!parsed) return "invalid";
  const expected = crypto.createHmac("sha256", secret).update(`${parsed.signedT}.${body}`, "utf8").digest();
  if (!crypto.timingSafeEqual(expected, Buffer.from(parsed.v1, "hex"))) return "invalid";
  // Age is judged only for a proven sender, so "stale" always means a real delivery that came late or a wrong clock here.
  return Math.abs(nowSeconds - parsed.seconds) <= toleranceSeconds ? "valid" : "stale";
}

export function verifyFirmaSignature(input: {
  body: string;
  current: HeaderValue;
  previous: HeaderValue;
  secret: string;
  nowSeconds: number;
  toleranceSeconds: number;
}): FirmaSignatureVerdict {
  const verdicts = [input.current, input.previous].map((header) =>
    verifyOne(input.body, header, input.secret, input.nowSeconds, input.toleranceSeconds),
  );
  if (verdicts.includes("valid")) return "valid";
  return verdicts.includes("stale") ? "stale" : "invalid";
}
