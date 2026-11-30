import { NextRequest, NextResponse } from "next/server";
import { randomBytes } from "node:crypto";
import * as Sentry from "@sentry/nextjs";
import { z } from "zod";
import { hashEmail } from "../../../../../../payments/src/provider";
import { tokenHash } from "../../../../../../payments/src/delivery";
import { createErasureRequest } from "../../../../../../payments/src/retention";
import { GLOBAL } from "../../../../../../payments/src/settings_registry";
import { ERASURE_COPY } from "../../../../../src/lib/privacy/erasure-copy";

export const runtime = "nodejs";

const RequestBody = z.object({ email: z.string().trim().toLowerCase().email().max(254) });

/**
 * POST /api/privacy/erasure/request { email }: records a buyer erasure request (GDPR Art. 17).
 *
 * The answer is the same whether or not the email has an order, so the route does not reveal who is a buyer.
 * Only the SHA-256 of the confirmation token is stored. The confirmation link that carries the token is NOT sent yet:
 * buyer-facing email waits for counsel-approved copy (web/src/lib/privacy/erasure-copy.ts). Until that is wired, a request
 * can be recorded but cannot be confirmed by the buyer, and the report states this gap.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    console.warn("[privacy] request body is not valid JSON; answered 400 Bad Request");
    return NextResponse.json({ ok: false, error: "Bad Request" }, { status: 400 });
  }
  const parsed = RequestBody.safeParse(raw);
  if (!parsed.success) return NextResponse.json({ ok: false, error: "Bad Request" }, { status: 400 });

  const emailHash = hashEmail(parsed.data.email);
  const token = randomBytes(32).toString("base64url");
  try {
    await createErasureRequest(emailHash, tokenHash(token));
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    console.error("[privacy] erasure request store failed:", error.name);
    Sentry.captureException(error, { tags: { surface: "privacy", reason: "erasure_request_store_failed" } });
    return NextResponse.json(
      { ok: false, error: "Service Unavailable" },
      { status: 503, headers: { "retry-after": String(GLOBAL.retention.unavailable_retry_after_seconds) } },
    );
  }
  return NextResponse.json({ ok: true, message: ERASURE_COPY.requestAccepted }, { status: 202 });
}
