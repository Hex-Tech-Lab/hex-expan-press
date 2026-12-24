import crypto from "node:crypto";

/** Signs a body the way Firma documents it: `t=<unix seconds>,v1=<HMAC-SHA256 hex of "<t>.<body>">`. */
export function firmaSignature(body: string, secret: string, t: number = Math.floor(Date.now() / 1000)): string {
  return `t=${t},v1=${crypto.createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;
}
