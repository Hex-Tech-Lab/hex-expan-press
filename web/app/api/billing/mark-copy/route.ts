import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { reportPaymentFault } from "../../../../../payments/src/fault_reporter";
import { GLOBAL, markCopyUrl } from "../../../../../payments/src/settings_registry";
import { WebhookInFlightError } from "../../../../../payments/src/webhook_core";
import { MarkCopyStoppedError } from "../../../../../src/use_cases/billing/mark_buyer_copy";
import { runMarkCopyJob } from "../../../../../src/use_cases/billing/run_mark_copy_job";
import { readQstashJob, stopJob } from "../../../../src/lib/qstash-job";
import { withheldMessageFault } from "../webhook/withheld_message_fault";

export const runtime = "nodejs";
// Next.js reads this as a literal. watermark.job_budget_ms is bounded below it (WATERMARK_LIMITS).
export const maxDuration = 300;

const AREA = "billing.mark_copy";
const Job = z.object({ provider: z.string().min(1), saleId: z.string().min(1), productAlias: z.string().min(1), retries: z.number().int().min(0) });

function parseJob(body: string): z.infer<typeof Job> | null {
  try {
    return Job.safeParse(JSON.parse(body)).data ?? null;
  } catch (err) {
    // The caller reports it to Sentry, like any other body that is not a job.
    console.error("[billing.mark_copy] the body is not JSON:", err instanceof Error ? err.name : "unknown error");
    return null;
  }
}

/**
 * POST /api/billing/mark-copy: the job that makes one buyer's own copy and sends its link (ADR 0104), queued by the sale webhook.
 * QStash repeats it on any other answer than 2xx, except on 489, which ends it.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  const signed = await readQstashJob(request, markCopyUrl, { area: AREA, job: "mark-copy", maxBytes: GLOBAL.server.max_body_bytes });
  if ("refusal" in signed) return signed.refusal;
  const queued = parseJob(signed.body);
  if (!queued) {
    reportPaymentFault(new Error("the marking job has a body that is no marking job"), { area: AREA, level: "error", tags: { path: "bad_body" } });
    return stopJob();
  }
  const { retries, ...job } = queued;
  const about = (path: string) => ({ area: AREA, tags: { path, provider: job.provider }, extra: { saleId: job.saleId } });
  // Whole numbers only: the count is written to the row, and decides which try is the last.
  const retried = Number(/^\d+$/.exec(request.headers.get("upstash-retried") ?? "")?.[0] ?? 0);
  const lastTry = retried >= retries;
  // The answer of the email service can repeat the buyer's address, so a report holds the names of the fault and its causes only.
  const withheld = (err: unknown, status: number) => withheldMessageFault(err, status, "marking job");
  try {
    const outcome = await runMarkCopyJob(job, { tries: retried + 1, lastTry });
    return NextResponse.json({ ok: true, outcome });
  } catch (err) {
    if (err instanceof MarkCopyStoppedError) {
      reportPaymentFault(withheld(err, 489), { ...about(err.code), level: "error" });
      return stopJob();
    }
    // Another run of this job holds the lock. It does the work, so this is no fault, unless nothing comes after it to finish the job.
    if (lastTry) reportPaymentFault(withheld(err, 503), { ...about("last_try_failed"), level: "error" });
    else if (!(err instanceof WebhookInFlightError)) reportPaymentFault(withheld(err, 503), { ...about("try_failed"), level: "warning" });
    return NextResponse.json({ ok: false, error: "Service Unavailable" }, { status: 503 });
  }
}
