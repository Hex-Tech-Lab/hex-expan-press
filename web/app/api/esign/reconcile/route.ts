import { NextRequest, NextResponse } from "next/server";
import { EnvSettingsAdapter } from "../../../../../src/adapters/settings/env_settings.adapter";
import { SupabaseAdapter } from "../../../../../src/adapters/database/supabase.adapter";
import { QstashEvidenceQueue } from "../../../../../src/adapters/esign/qstash_evidence_queue";
import { reconcileEsignEnvelopesUseCase } from "../../../../../src/use_cases/reconcile_esign_envelopes";
import { reportPaymentFault } from "../../../../../src/infrastructure/fault_reporter";
import { readSignedJob } from "../../../../src/lib/esign-job";

export const runtime = "nodejs";

/** POST /api/esign/reconcile: the daily check for signed agreements whose completion message was missed (ADR 0115 step 5). Repeating it is safe. */
export async function POST(request: NextRequest): Promise<NextResponse> {
  const signed = await readSignedJob(request, "reconcile");
  if ("refusal" in signed) return signed.refusal;
  try {
    const result = await reconcileEsignEnvelopesUseCase(new EnvSettingsAdapter(), new SupabaseAdapter(), new QstashEvidenceQueue());
    // The use case reports each failed envelope and an unfinished run. The 500 makes QStash try the run again.
    const ok = result.failed === 0 && result.complete;
    return NextResponse.json({ ok, ...result }, { status: ok ? 200 : 500 });
  } catch (err) {
    reportPaymentFault(err, { area: "esign.reconcile", level: "error", tags: { path: "run_failed" } });
    return NextResponse.json({ ok: false, error: "Internal Server Error" }, { status: 500 });
  }
}
