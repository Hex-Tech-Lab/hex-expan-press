import { NextRequest, NextResponse } from "next/server";
import * as Sentry from "@sentry/nextjs";
import { Receiver, SignatureError } from "@upstash/qstash";
import { expireStaleErasureRequests, purgeExpiredBuyerData } from "../../../../../payments/src/retention";
import { GLOBAL } from "../../../../../payments/src/settings_registry";

export const runtime = "nodejs";

/**
 * POST /api/privacy/retention-purge: the daily retention job, called by an Upstash QStash schedule.
 *
 * The request is authenticated with the QStash signature, verified by the official SDK Receiver (no hand-rolled
 * signature code). The verify `url` is built from the configured public origin, as the SDK requires; request.url is
 * not used, because behind a proxy it differs from the published URL. The job is idempotent, so a replay inside the
 * signature's five-minute window changes nothing.
 *
 * Responses: 200 with the counts, 401 Unauthorized (missing or invalid signature), 500 Internal Server Error (missing
 * signing keys, or a store fault; QStash retries a non-2xx answer). Every failure is logged and reported to Sentry.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  const signature = request.headers.get("upstash-signature");
  if (!signature) return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  const body = await request.text();

  const receiver = new Receiver({
    currentSigningKey: process.env.QSTASH_CURRENT_SIGNING_KEY,
    nextSigningKey: process.env.QSTASH_NEXT_SIGNING_KEY,
  });
  try {
    await receiver.verify({ signature, body, url: `${GLOBAL.site.origin}/api/privacy/retention-purge` });
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    if (err instanceof SignatureError) {
      console.error("[privacy] retention purge: invalid QStash signature");
      return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
    }
    // Missing signing keys (a plain Error from the SDK) is a deployment fault, not a caller fault: report it loudly.
    console.error("[privacy] retention purge: signature verification could not run:", error.name);
    Sentry.captureException(error, { tags: { surface: "privacy", reason: "retention_purge_verify_failed" } });
    return NextResponse.json({ ok: false, error: "Internal Server Error" }, { status: 500 });
  }

  try {
    const now = new Date();
    const purged = await purgeExpiredBuyerData(now);
    const expired = await expireStaleErasureRequests(now);
    return NextResponse.json({ ok: true, ...purged, erasure_requests_expired: expired }, { status: 200 });
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    console.error("[privacy] retention purge failed:", error.name);
    Sentry.captureException(error, { tags: { surface: "privacy", reason: "retention_purge_failed" } });
    return NextResponse.json({ ok: false, error: "Internal Server Error" }, { status: 500 });
  }
}
