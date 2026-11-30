import { NextRequest, NextResponse } from "next/server";
import { randomBytes } from "node:crypto";
import * as Sentry from "@sentry/nextjs";
import { z } from "zod";
import { hashEmail } from "../../../../../../payments/src/provider";
import { tokenHash } from "../../../../../../payments/src/delivery";
import { createErasureRequest } from "../../../../../../payments/src/retention";
import { GLOBAL } from "../../../../../../payments/src/settings_registry";
import { ERASURE_COPY, ERASURE_COPY_STATUS } from "../../../../../src/lib/privacy/erasure-copy";
import { checkErasureRequestLimit, clientKey } from "../../../../../src/lib/privacy/request-limit";

export const runtime = "nodejs";

const RequestBody = z.object({ email: z.string().trim().toLowerCase().email().max(254) });

/**
 * POST /api/privacy/erasure/request { email }: records a buyer erasure request (GDPR Art. 17).
 *
 * Closed by default (GLOBAL.retention.erasure_requests_open): the confirmation email is not wired yet, so a request
 * could not be confirmed. Once open, each client is rate limited (sliding window, registry limits), and the answer is
 * the same whether or not the email has an order, so the route does not reveal who is a buyer.
 * Only the SHA-256 of the confirmation token is stored, and the token is never returned.
 *
 * Responses: 202 accepted; 400 malformed body; 429 Too Many Requests (rate limit, Retry-After); 503 Service Unavailable
 * (closed, or a store or limiter fault: Retry-After, reported to Sentry).
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  const retryAfter = { "retry-after": String(GLOBAL.retention.unavailable_retry_after_seconds) };
  if (!GLOBAL.retention.erasure_requests_open) {
    return NextResponse.json(
      { ok: false, message: ERASURE_COPY.requestsClosed, copy_status: ERASURE_COPY_STATUS },
      { status: 503, headers: retryAfter },
    );
  }

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    console.warn("[privacy] request body is not valid JSON; answered 400 Bad Request");
    return NextResponse.json({ ok: false, error: "Bad Request" }, { status: 400 });
  }
  const parsed = RequestBody.safeParse(raw);
  if (!parsed.success) return NextResponse.json({ ok: false, error: "Bad Request" }, { status: 400 });

  try {
    const limit = await checkErasureRequestLimit(clientKey(request.headers));
    if (!limit.success) {
      return NextResponse.json(
        { ok: false, message: ERASURE_COPY.rateLimited, error: "Too Many Requests" },
        { status: 429, headers: { "retry-after": String(limit.retryAfterSeconds) } },
      );
    }
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    console.error("[privacy] erasure request limiter failed:", error.name);
    Sentry.captureException(error, { tags: { surface: "privacy", reason: "erasure_request_limiter_failed" } });
    return NextResponse.json({ ok: false, error: "Service Unavailable" }, { status: 503, headers: retryAfter });
  }

  const emailHash = hashEmail(parsed.data.email);
  const token = randomBytes(32).toString("base64url");
  try {
    await createErasureRequest(emailHash, tokenHash(token));
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    console.error("[privacy] erasure request store failed:", error.name);
    Sentry.captureException(error, { tags: { surface: "privacy", reason: "erasure_request_store_failed" } });
    return NextResponse.json({ ok: false, error: "Service Unavailable" }, { status: 503, headers: retryAfter });
  }
  return NextResponse.json({ ok: true, message: ERASURE_COPY.requestAccepted }, { status: 202 });
}
