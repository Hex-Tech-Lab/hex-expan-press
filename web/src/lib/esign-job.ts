import { NextRequest, NextResponse } from "next/server";
import { Receiver, SignatureError } from "@upstash/qstash";
import { esignJobUrl } from "../../../src/config/esign";
import { reportPaymentFault } from "../../../src/infrastructure/fault_reporter";

/** The body of a job QStash signed for this address, or the answer to give instead. An unsigned call does nothing. */
export async function readSignedJob(request: NextRequest, job: Parameters<typeof esignJobUrl>[0]): Promise<{ body: string } | { refusal: NextResponse }> {
  const refuse = (status: 401 | 500, error: string) => ({ refusal: NextResponse.json({ ok: false, error }, { status }) });
  const signature = request.headers.get("upstash-signature");
  if (!signature) return refuse(401, "Unauthorized");
  try {
    const body = await request.text();
    const receiver = new Receiver({
      currentSigningKey: process.env.QSTASH_CURRENT_SIGNING_KEY,
      nextSigningKey: process.env.QSTASH_NEXT_SIGNING_KEY,
      // Without this, QSTASH_DEV in the environment makes the SDK accept its public development key.
      devMode: false,
    });
    await receiver.verify({ signature, body, url: esignJobUrl(job) });
    return { body };
  } catch (err) {
    if (err instanceof SignatureError) {
      // Anybody can send a wrong signature to a public address, so it is logged and not sent to Sentry, where it could use up the quota.
      console.error(`[esign.job] ${job}: invalid QStash signature`);
      return refuse(401, "Unauthorized");
    }
    // Missing signing keys or an unknown site address is a deployment fault, not a caller fault.
    reportPaymentFault(err, { area: "esign.job", level: "error", tags: { path: "verify_failed", job } });
    return refuse(500, "Internal Server Error");
  }
}
