import { SettingsRegistryPort } from "../domain/settings/settings.port.ts";
import { createEsignAdapter } from "../adapters/esign/esign.factory.ts";
import type { EsignEnvelopeStore } from "../domain/esign/envelope_store.ts";
import type { EsignEvidenceQueue } from "../domain/esign/evidence_queue.ts";
import { reportPaymentFault } from "../infrastructure/fault_reporter.ts";
import { ESIGN_CONFIG } from "../config/esign.ts";

const AREA = "esign.reconcile";
const DAY_MS = 86_400_000;

export interface ReconcileResult {
  /** Envelopes without a consent that the provider was asked about. */
  checked: number;
  /** Finished at the provider, so their evidence job was queued again. */
  queued: number;
  /** Envelopes that could not be checked or queued. Each is reported. */
  failed: number;
  /** False when the run ended at its limit or time budget, so more envelopes may be waiting. */
  complete: boolean;
}

/**
 * Finds agreements that were signed although no completion message was processed, and queues their evidence job. It writes no consent
 * itself. An envelope that is still open, declined, cancelled or expired is left alone.
 */
export async function reconcileEsignEnvelopesUseCase(
  settingsRegistry: SettingsRegistryPort,
  envelopes: Pick<EsignEnvelopeStore, "listEnvelopesWithoutConsent">,
  queue: EsignEvidenceQueue,
  now: () => number = Date.now
): Promise<ReconcileResult> {
  const started = now();
  const providers = createEsignAdapter((await settingsRegistry.getPortalSettings()).esign);
  const waiting = await envelopes.listEnvelopesWithoutConsent(new Date(started - ESIGN_CONFIG.reconcile_window_days * DAY_MS), ESIGN_CONFIG.reconcile_max_envelopes);
  // The day is part of the job id: QStash may remember an id for months, and a job it has already given up on must run again.
  const trigger = `daily-${new Date(started).toISOString().slice(0, 10)}`;
  const result: ReconcileResult = { checked: 0, queued: 0, failed: 0, complete: waiting.length < ESIGN_CONFIG.reconcile_max_envelopes };

  for (const { provider, envelopeId } of waiting) {
    if (now() - started > ESIGN_CONFIG.reconcile_budget_ms) {
      result.complete = false;
      break;
    }
    try {
      result.checked++;
      if ((await providers.forProvider(provider).envelopeState(envelopeId)) !== "finished") continue;
      await queue.enqueue({ provider, envelopeId, ip: null, userAgent: null }, trigger);
      result.queued++;
      reportPaymentFault(new Error(`signed envelope ${envelopeId} had no consent; its evidence job was queued by the daily check`), { area: AREA, level: "warning", tags: { path: "missed_completion", provider } });
    } catch (err) {
      result.failed++;
      reportPaymentFault(err, { area: AREA, level: "error", tags: { path: "envelope_check_failed", provider } });
    }
  }
  if (!result.complete) {
    reportPaymentFault(new Error(`the daily e-sign check ended after ${result.checked} of ${waiting.length} listed envelopes; more may be waiting`), { area: AREA, level: "error", tags: { path: "run_incomplete" } });
  }
  return result;
}
