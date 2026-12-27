import { NextRequest, NextResponse } from "next/server";
import * as Sentry from "@sentry/nextjs";
import { Receiver, SignatureError } from "@upstash/qstash";
import { purgeExpiredBuyerData } from "../../../../../payments/src/retention";
import { bookMissedRefunds } from "../../../../../payments/src/refund_booking";
import { retentionPurgeUrl } from "../../../../../payments/src/settings_registry";

export const runtime = "nodejs";

/**
 * POST /api/privacy/retention-purge: the daily job, invoked by an Upstash QStash schedule. It purges expired buyer data, then books
 * refunds whose ledger row is missing. Both can be repeated, so a failure of the second answers 500 and the whole job runs again.
 * Verifies the QStash signature with the official SDK against the registry origin and path.
 * Register the schedule only after the sale_contacts migration is applied: until then every call fails and is reported.
 * Never logs or returns buyer email addresses.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  const signature = request.headers.get("upstash-signature");
  if (!signature) return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  const body = await request.text();

  const receiver = new Receiver({
    currentSigningKey: process.env.QSTASH_CURRENT_SIGNING_KEY,
    nextSigningKey: process.env.QSTASH_NEXT_SIGNING_KEY,
    // Without this, QSTASH_DEV in the environment makes the SDK accept its public development key.
    devMode: false,
  });
  try {
    await receiver.verify({ signature, body, url: retentionPurgeUrl() });
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    if (err instanceof SignatureError) {
      console.error("[privacy] retention purge: invalid QStash signature");
      return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
    }
    // Missing signing keys (a plain Error from the SDK) is a deployment fault, not a caller fault.
    console.error("[privacy] retention purge: signature verification could not run:", error.name);
    Sentry.captureException(error, { tags: { surface: "privacy", reason: "retention_purge_verify_failed" } });
    return NextResponse.json({ ok: false, error: "Internal Server Error" }, { status: 500 });
  }

  try {
    const purged = await purgeExpiredBuyerData(new Date());
    const refunds = await bookMissedRefunds().catch((err: unknown) => {
      console.error("[privacy] refund check failed:", err instanceof Error ? err.name : "unknown");
      Sentry.captureException(err, { tags: { surface: "ledger", reason: "refund_check_failed" } });
      return null;
    });
    if (!refunds) return NextResponse.json({ ok: false, error: "Internal Server Error", ...purged }, { status: 500 });
    return NextResponse.json({ ok: true, ...purged, ...refunds }, { status: 200 });
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    console.error("[privacy] retention purge failed:", error.name);
    Sentry.captureException(error, { tags: { surface: "privacy", reason: "retention_purge_failed" } });
    return NextResponse.json({ ok: false, error: "Internal Server Error" }, { status: 500 });
  }
}
