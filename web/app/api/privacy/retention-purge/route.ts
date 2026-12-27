import { NextRequest, NextResponse } from "next/server";
import * as Sentry from "@sentry/nextjs";
import { Receiver, SignatureError } from "@upstash/qstash";
import { purgeExpiredBuyerData } from "../../../../../payments/src/retention";
import { bookMissedRefunds } from "../../../../../payments/src/refund_booking";
import { retentionPurgeUrl } from "../../../../../payments/src/settings_registry";
import { cleanUpBuyerCopies } from "../../../../../src/use_cases/billing/clean_up_buyer_copies";

export const runtime = "nodejs";
/** Seconds. Next.js reads this at build time, so it cannot come from the settings. */
export const maxDuration = 300;
/** Kept free at the end of the job, to send the reports and the answer. */
const ANSWER_MS = 10_000;

/**
 * POST /api/privacy/retention-purge: the daily job, invoked by an Upstash QStash schedule. It purges expired buyer data, books
 * refunds whose ledger row is missing, cleans up buyers' own copies of books and reports the copies still not made (ADR 0104).
 * Every step can be repeated, so a failure of any answers 500 and the whole job runs again.
 * Verifies the QStash signature with the official SDK against the registry origin and path.
 * Register the schedule only after the sale_contacts migration is applied: until then every call fails and is reported.
 * Never logs or returns buyer email addresses.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  const endBy = Date.now() + maxDuration * 1000 - ANSWER_MS;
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

  // Each step stands alone: a fault in one is reported and does not keep the others from running. allSettled, because the report of a
  // fault can fail too. The purge goes first: a refund booked now copies the buyer's hash from its sale, and must not bring back one
  // that the purge is clearing. The clean-up of copies follows it too: a copy goes when its buyer's contact is gone.
  const now = new Date();
  const purge = await Promise.allSettled([
    runStep("retention purge", { surface: "privacy", reason: "retention_purge_failed" }, () => purgeExpiredBuyerData(now)),
  ]);
  const checks = await Promise.allSettled([
    runStep("refund check", { surface: "ledger", reason: "refund_check_failed" }, () => bookMissedRefunds()),
    runStep("buyer copies check", { surface: "privacy", reason: "buyer_copies_check_failed" }, async () => ({ ...(await cleanUpBuyerCopies(now, endBy)) })),
  ]);
  const results = [...purge, ...checks].map((step) => (step.status === "fulfilled" ? step.value : null));
  const done = Object.assign({}, ...results);
  if (results.includes(null)) return NextResponse.json({ ok: false, error: "Internal Server Error", ...done }, { status: 500 });
  return NextResponse.json({ ok: true, ...done }, { status: 200 });
}

/** Runs one step of the daily job. Null when it failed; the fault is reported here, and only its name is logged. */
async function runStep(name: string, tags: Record<string, string>, step: () => Promise<Record<string, number>>): Promise<Record<string, number> | null> {
  try {
    return await step();
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    console.error(`[privacy] ${name} failed:`, error.name);
    Sentry.captureException(error, { tags });
    return null;
  }
}
