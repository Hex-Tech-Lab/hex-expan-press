import { NextRequest, NextResponse } from "next/server";
import { EnvSettingsAdapter } from "../../../../../src/adapters/settings/env_settings.adapter";
import { SupabaseAdapter } from "../../../../../src/adapters/database/supabase.adapter";
import { QstashEvidenceQueue } from "../../../../../src/adapters/esign/qstash_evidence_queue";
import { reconcileEsignEnvelopesUseCase } from "../../../../../src/use_cases/reconcile_esign_envelopes";
import { keepSignedAgreementsUseCase } from "../../../../../src/use_cases/keep_signed_agreements";
import { getAgreementCopiesAdapter } from "../../../../../src/adapters/storage/agreement_copies.adapter";
import { reportPaymentFault } from "../../../../../src/infrastructure/fault_reporter";
import { readSignedJob } from "../../../../src/lib/esign-job";

export const runtime = "nodejs";
/** Room for both steps (reconcile_budget_ms and agreement_copies_budget_ms) and the requests that are open when a budget ends. */
export const maxDuration = 300;

async function step<T extends { failed: number; complete: boolean }>(path: string, run: () => Promise<T>): Promise<{ ok: boolean; result: T | null }> {
  try {
    const result = await run();
    return { ok: result.failed === 0 && result.complete, result };
  } catch (err) {
    reportPaymentFault(err, { area: "esign.reconcile", level: "error", tags: { path } });
    return { ok: false, result: null };
  }
}

/**
 * POST /api/esign/reconcile: the daily check for signed agreements whose completion message was missed (ADR 0115 step 5), and of both
 * copies of every signed agreement (ADR 0121). Neither step stops the other. Repeating them is safe.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  const signed = await readSignedJob(request, "reconcile");
  if ("refusal" in signed) return signed.refusal;
  const database = new SupabaseAdapter();
  const missed = await step("run_failed", () => reconcileEsignEnvelopesUseCase(new EnvSettingsAdapter(), database, new QstashEvidenceQueue()));
  const copies = await step("copies_run_failed", () => keepSignedAgreementsUseCase(database, getAgreementCopiesAdapter));
  // Each fault is reported where it happens. The 500 makes QStash try the run again.
  const ok = missed.ok && copies.ok;
  return NextResponse.json({ ok, ...missed.result, copies: copies.result }, { status: ok ? 200 : 500 });
}
