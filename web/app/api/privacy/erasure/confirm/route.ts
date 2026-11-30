import { NextRequest, NextResponse } from "next/server";
import * as Sentry from "@sentry/nextjs";
import { z } from "zod";
import { tokenHash } from "../../../../../../payments/src/delivery";
import { confirmErasureRequest, RetentionStoreError } from "../../../../../../payments/src/retention";
import { GLOBAL } from "../../../../../../payments/src/settings_registry";
import { ERASURE_COPY, ERASURE_COPY_STATUS, retainedNotice } from "../../../../../src/lib/privacy/erasure-copy";

export const runtime = "nodejs";

// A base64url token of 32 random bytes is 43 characters.
const ConfirmBody = z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) });

/**
 * POST /api/privacy/erasure/confirm { token }: confirms a buyer's erasure request by the token from the buyer's own link,
 * then executes it at once (within the 30-day deadline, GDPR Art. 12(3)).
 *
 * The token is read from the body, never the URL, so it is not written to access logs. Responses:
 * 200 executed (with the kept records and the date each is removed, in Cairo time), 400 malformed, 404 unknown token,
 * 410 expired, 503 store unavailable (Retry-After; the buyer may retry), 500 other fault (reported to Sentry).
 * The copy is draft and awaits counsel review (ERASURE_COPY_STATUS).
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    console.warn("[privacy] request body is not valid JSON; answered 400 Bad Request");
    return NextResponse.json({ ok: false, error: "Bad Request" }, { status: 400 });
  }
  const parsed = ConfirmBody.safeParse(raw);
  if (!parsed.success) return NextResponse.json({ ok: false, error: "Bad Request" }, { status: 400 });

  try {
    const outcome = await confirmErasureRequest(tokenHash(parsed.data.token));
    if (outcome.kind === "not_found") {
      return NextResponse.json({ ok: false, message: ERASURE_COPY.linkInvalid, copy_status: ERASURE_COPY_STATUS }, { status: 404 });
    }
    if (outcome.kind === "expired") {
      return NextResponse.json({ ok: false, message: ERASURE_COPY.linkExpired, copy_status: ERASURE_COPY_STATUS }, { status: 410 });
    }
    const tz = GLOBAL.retention.display_timezone;
    const retained = outcome.result.retained.map((hold) => ({
      reason: hold.reason,
      notice: retainedNotice(hold.reason, hold.until, tz),
    }));
    return NextResponse.json(
      {
        ok: true,
        erased_sales: outcome.result.erased_sales,
        message: retained.length > 0 ? ERASURE_COPY.partlyRetained : ERASURE_COPY.erased,
        retained,
        copy_status: ERASURE_COPY_STATUS,
      },
      { status: 200 },
    );
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    const name = error.name;
    console.error("[privacy] erasure confirmation failed:", name);
    Sentry.captureException(error, { tags: { surface: "privacy", reason: "erasure_confirm_failed" } });
    if (error instanceof RetentionStoreError) {
      return NextResponse.json(
        { ok: false, error: "Service Unavailable" },
        { status: 503, headers: { "retry-after": String(GLOBAL.retention.unavailable_retry_after_seconds) } },
      );
    }
    return NextResponse.json({ ok: false, error: "Internal Server Error" }, { status: 500 });
  }
}
