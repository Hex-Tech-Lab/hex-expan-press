import { createHash, createHmac } from "node:crypto";

const b64 = (value: string | Buffer): string => Buffer.from(value).toString("base64url");

/** The Upstash-Signature header as QStash makes it: a JWT (HS256) over the address and the SHA-256 of the body (docs: qstash/howto/signature). */
export function qstashSignature(body: string, url: string, key: string): string {
  const now = Math.floor(Date.now() / 1000);
  const claims = { iss: "Upstash", sub: url, exp: now + 300, nbf: now - 5, iat: now, jti: "jwt_test", body: createHash("sha256").update(body).digest("base64url") };
  const unsigned = `${b64(JSON.stringify({ alg: "HS256", typ: "JWT" }))}.${b64(JSON.stringify(claims))}`;
  return `${unsigned}.${createHmac("sha256", key).update(unsigned).digest("base64url")}`;
}
