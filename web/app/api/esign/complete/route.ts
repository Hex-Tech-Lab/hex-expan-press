import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { EnvSettingsAdapter } from "../../../../../src/adapters/settings/env_settings.adapter";
import { SupabaseAdapter } from "../../../../../src/adapters/database/supabase.adapter";
import { completeEsignEnvelopeUseCase } from "../../../../../src/use_cases/complete_esign_envelope";
import { WebhookValidationError } from "../../../../../src/domain/webhook/webhook_errors";
import { reportPaymentFault } from "../../../../../src/infrastructure/fault_reporter";
import { classifyEsignFault, settleEsignFault } from "../../../../src/lib/esign-fault";
import { readSignedJob } from "../../../../src/lib/esign-job";

export const runtime = "nodejs";
/** Reading the signed PDF, storing it, and the second copy, each with its own time limit. */
export const maxDuration = 300;

const Job = z.object({ provider: z.string().min(1), envelopeId: z.string().min(1), ip: z.string().nullable(), userAgent: z.string().nullable() });

function parseJob(body: string): z.infer<typeof Job> {
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch (caught) {
    throw Object.assign(new WebhookValidationError("e-sign evidence job validation failed: the body is not JSON"), { cause: caught });
  }
  const parsed = Job.safeParse(raw);
  if (!parsed.success) throw new WebhookValidationError(`e-sign evidence job validation failed: ${parsed.error.issues.map((i) => i.path.join(".")).join(", ")}`);
  return parsed.data;
}

/**
 * POST /api/esign/complete: the evidence job of one finished envelope, queued by the Firma webhook or by the daily check (ADR 0115 step 5).
 * QStash repeats it on any other answer than 2xx, except on 489, which ends it and keeps it in the list of failed messages.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  const signed = await readSignedJob(request, "complete");
  if ("refusal" in signed) return signed.refusal;
  const settingsRegistry = new EnvSettingsAdapter();
  try {
    await completeEsignEnvelopeUseCase(parseJob(signed.body), settingsRegistry, new SupabaseAdapter());
    return NextResponse.json({ ok: true });
  } catch (err) {
    const fault = classifyEsignFault(err);
    reportPaymentFault(err, fault.report);
    const status = await settleEsignFault(fault, err, Buffer.from(signed.body, "utf8"), settingsRegistry);
    if (status >= 500) return NextResponse.json({ ok: false, error: status === 503 ? "Service Unavailable" : "Internal Server Error" }, { status });
    return NextResponse.json({ ok: false, error: "Refused" }, { status: 489, headers: { "Upstash-NonRetryable-Error": "true" } });
  }
}
