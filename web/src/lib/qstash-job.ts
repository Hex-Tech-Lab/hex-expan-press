import { NextRequest, NextResponse } from "next/server";
import { Receiver, SignatureError } from "@upstash/qstash";
import { reportPaymentFault } from "../../../src/infrastructure/fault_reporter";
import { FileTooLargeError, readBody } from "../../../src/infrastructure/read_body";

interface JobLabel {
  area: string;
  job: string;
  /** Largest request that is read, from the settings of the side the job belongs to. */
  maxBytes: number;
}

/** The answer that ends a queued job: QStash does not repeat it and keeps it in its list of failed messages. */
export function stopJob(): NextResponse {
  return NextResponse.json({ ok: false, error: "Refused" }, { status: 489, headers: { "Upstash-NonRetryable-Error": "true" } });
}

/** Read before the signature can be checked, so anybody can send it: at most `limit` bytes are held in memory. */
async function readCapped(request: NextRequest, limit: number): Promise<string> {
  if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error("the largest size of a job request is not set, so none is read");
  return request.body ? new TextDecoder().decode(await readBody(new Response(request.body), limit)) : "";
}

/**
 * The body of a job QStash signed for this address, or the answer to give instead. An unsigned call does nothing.
 * `url` is a function, because an address that is not set up is a fault of the deployment and answers 500.
 */
export async function readQstashJob(request: NextRequest, url: () => string, label: JobLabel): Promise<{ body: string } | { refusal: NextResponse }> {
  const refuse = (status: 401 | 413 | 500, error: string) => ({ refusal: NextResponse.json({ ok: false, error }, { status }) });
  const signature = request.headers.get("upstash-signature");
  if (!signature) return refuse(401, "Unauthorized");
  try {
    const body = await readCapped(request, label.maxBytes);
    const receiver = new Receiver({
      currentSigningKey: process.env.QSTASH_CURRENT_SIGNING_KEY,
      nextSigningKey: process.env.QSTASH_NEXT_SIGNING_KEY,
      // Without this, QSTASH_DEV in the environment makes the SDK accept its public development key.
      devMode: false,
    });
    await receiver.verify({ signature, body, url: url() });
    return { body };
  } catch (err) {
    if (err instanceof SignatureError) {
      // Anybody can send a wrong signature to a public address, so it is logged and not sent to Sentry, where it could use up the quota.
      console.error(`[${label.area}] ${label.job}: invalid QStash signature`);
      return refuse(401, "Unauthorized");
    }
    if (err instanceof FileTooLargeError) {
      // Nobody has signed it yet, so it is logged only, like a wrong signature.
      console.error(`[${label.area}] ${label.job}: the request is larger than ${label.maxBytes} bytes`);
      return refuse(413, "Payload Too Large");
    }
    // Missing signing keys or an unknown site address is a deployment fault, not a caller fault.
    reportPaymentFault(err, { area: label.area, level: "error", tags: { path: "verify_failed", job: label.job } });
    return refuse(500, "Internal Server Error");
  }
}
