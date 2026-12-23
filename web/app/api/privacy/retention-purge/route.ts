import { NextRequest, NextResponse } from "next/server";
import * as Sentry from "@sentry/nextjs";
import { Receiver, SignatureError } from "@upstash/qstash";
import { purgeExpiredBuyerData, RetentionStoreError } from "../../../../../payments/src/retention";
import { GLOBAL, saleContactsCaptureOn } from "../../../../../payments/src/settings_registry";

export const runtime = "nodejs";

// PostgREST (PGRST202: function not found in schema cache) and Postgres (42883: undefined function, 42P01: undefined table).
const MISSING_PURGE_FUNCTION_CODES = new Set(["PGRST202", "42883", "42P01"]);

/**
 * POST /api/privacy/retention-purge: daily retention purge invoked by an Upstash QStash schedule.
 * Verifies the QStash signature with the official SDK against the registry origin and path.
 * Never logs or returns buyer email addresses.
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
    await receiver.verify({ signature, body, url: `${GLOBAL.delivery.download_origin}${GLOBAL.retention.purge_path}` });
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
    return NextResponse.json({ ok: true, ...purged }, { status: 200 });
  } catch (err) {
    if (
      !saleContactsCaptureOn() &&
      err instanceof RetentionStoreError &&
      err.code !== undefined &&
      MISSING_PURGE_FUNCTION_CODES.has(err.code)
    ) {
      return NextResponse.json(
        { ok: true, skipped: true, reason: "purge_function_missing_capture_disabled", contacts_deleted: 0 },
        { status: 200 },
      );
    }
    const error = err instanceof Error ? err : new Error(String(err));
    console.error("[privacy] retention purge failed:", error.name);
    Sentry.captureException(error, { tags: { surface: "privacy", reason: "retention_purge_failed" } });
    return NextResponse.json({ ok: false, error: "Internal Server Error" }, { status: 500 });
  }
}
