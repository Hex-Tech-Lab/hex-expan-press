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
  /** Envelopes the provider answered 404 Not Found for. Each is reported, and the run does not fail: asking again at once changes nothing. */
  gone: number;
  /** Envelopes made with the other kind of key (test or live). Live ones are reported. */
  skipped: number;
  /** Envelopes that could not be checked or queued. Each is reported. */
  failed: number;
  /** False when the run ended at its time budget, so more envelopes are waiting. */
  complete: boolean;
}

/**
 * Finds agreements that were signed although no completion message was processed, and queues their evidence job. It writes no consent
 * itself. An envelope that is still open, declined, cancelled or expired is left alone. So is one made with the other kind of key (test
 * or live), which the present key cannot read. Live agreements behind a test key are an error: the site runs with the wrong key.
 */
export async function reconcileEsignEnvelopesUseCase(
  settingsRegistry: SettingsRegistryPort,
  envelopes: Pick<EsignEnvelopeStore, "listEnvelopesWithoutConsent">,
  queue: EsignEvidenceQueue,
  now: () => number = Date.now
): Promise<ReconcileResult> {
  const started = now();
  const providers = createEsignAdapter((await settingsRegistry.getPortalSettings()).esign);
  const listed = await envelopes.listEnvelopesWithoutConsent(new Date(started - ESIGN_CONFIG.reconcile_window_days * DAY_MS), AbortSignal.timeout(ESIGN_CONFIG.reconcile_budget_ms));
  // Open and closed envelopes stay on the list for the whole window. Each run starts at another place, so when the budget ends a run,
  // they cannot hide the same signed one every time.
  const first = listed.length === 0 ? 0 : started % listed.length;
  const waiting = [...listed.slice(first), ...listed.slice(0, first)];
  // The day is part of the job id: QStash may remember an id for months, and a job it has already given up on must run again.
  const trigger = `daily-${new Date(started).toISOString().slice(0, 10)}`;
  const result: ReconcileResult = { checked: 0, queued: 0, gone: 0, skipped: 0, failed: 0, complete: true };
  let liveSkipped = 0;

  for (const { provider, envelopeId, providerMode } of waiting) {
    if (now() - started > ESIGN_CONFIG.reconcile_budget_ms) {
      result.complete = false;
      break;
    }
    try {
      const esign = providers.forProvider(provider);
      if (!esign.canReopen({ providerMode })) {
        result.skipped++;
        if (providerMode === "live") liveSkipped++;
        continue;
      }
      result.checked++;
      const state = await esign.envelopeState(envelopeId).catch((err: unknown) => {
        if ((err as { status?: unknown } | null)?.status === 404) return "gone" as const;
        throw err;
      });
      if (state === "gone") {
        result.gone++;
        reportPaymentFault(new Error(`404 Not Found for envelope ${envelopeId}, which has no consent here: deleted at the provider, or our address or key for it is wrong`), { area: AREA, level: providerMode === "live" ? "error" : "warning", tags: { path: "envelope_gone", provider } });
      }
      if (state !== "finished") continue;
      await queue.enqueue({ provider, envelopeId }, trigger);
      result.queued++;
      reportPaymentFault(new Error(`signed envelope ${envelopeId} had no consent; its evidence job was queued by the daily check`), { area: AREA, level: "warning", tags: { path: "missed_completion", provider } });
    } catch (err) {
      result.failed++;
      reportPaymentFault(err, { area: AREA, level: "error", tags: { path: "envelope_check_failed", provider } });
    }
  }
  if (liveSkipped > 0) {
    reportPaymentFault(new Error(`${liveSkipped} live agreement(s) without a consent were not checked: the e-sign key here is a test key`), { area: AREA, level: "error", tags: { path: "live_behind_test_key" } });
  }
  if (!result.complete) {
    reportPaymentFault(new Error(`the daily e-sign check ended after ${result.checked} of ${waiting.length} listed envelopes; the others are waiting`), { area: AREA, level: "error", tags: { path: "run_incomplete" } });
  }
  return result;
}
