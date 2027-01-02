import { createHash } from "node:crypto";
import { SettingsRegistryPort } from "../domain/settings/settings.port.ts";
import { createEsignAdapter } from "../adapters/esign/esign.factory.ts";
import { ConsentDatabasePort } from "../domain/governance/consent.port.ts";
import { WebhookValidationError } from "../domain/webhook/webhook_errors.ts";
import type { EsignEnvelopeStore } from "../domain/esign/envelope_store.ts";
import type { SecondAgreementStore } from "../domain/esign/agreement_files.ts";
import { getAgreementCopiesAdapter } from "../adapters/storage/agreement_copies.adapter.ts";
import { reportPaymentFault } from "../infrastructure/fault_reporter.ts";
import { copyAgreement } from "./keep_signed_agreements.ts";
import { ADAPTER_MISSING_ENVELOPE_ID, type EsignEvidenceJob } from "../domain/esign/evidence_queue.ts";
import { consentEvidencePathRules, CONSENT_EVIDENCE_SEGMENT_CONTRACT } from "../../payments/src/settings_registry.ts";

/**
 * Stores the evidence and the consent of one finished envelope. It may run more than once for the same envelope, also at the same time:
 * the unique (kind, external_ref) of the consents decides, and a repeat ends quietly. A WebhookValidationError is final; any other
 * error is worth another try.
 */
export async function completeEsignEnvelopeUseCase(
  job: EsignEvidenceJob,
  settingsRegistry: SettingsRegistryPort,
  database: ConsentDatabasePort & Pick<EsignEnvelopeStore, "findEnvelope">,
  openSecond: () => SecondAgreementStore = getAgreementCopiesAdapter
): Promise<void> {
  const { envelopeId, provider } = job;
  const esignAdapter = createEsignAdapter((await settingsRegistry.getPortalSettings()).esign).forProvider(provider);

  // Book, person and wording come from my own record, written before the envelope was sent. The job is only the signal that the
  // envelope is finished. A failed read throws, and the job runs again.
  const record = envelopeId === ADAPTER_MISSING_ENVELOPE_ID ? null : await database.findEnvelope(provider, envelopeId);
  if (!record) {
    // Final: nothing says whose signature this is, so no consent may be recorded. The route quarantines and reports it.
    throw new WebhookValidationError(`Webhook validation failed: completed envelope ${String(envelopeId).slice(0, 64)} was never recorded here`);
  }
  const { productId, signerId: userId, textVersion } = record;

  // Path gate (F-07): userId and envelopeId become the Storage object path `<userId>/<envelopeId>.pdf`, and the
  // upload runs with service_role. Refuse any value that cannot name an evidence object BEFORE a
  // path is built or anything is uploaded. Rules come from the settings registry; the DB CHECK is the backstop.
  // The registry rules may tighten this gate but cannot widen it: the whole-segment contract is enforced independently,
  // so a permissive or unanchored override cannot admit a slash, dot segment, or anything the DB CHECK would reject.
  const evidenceRules = consentEvidencePathRules();
  const userIdSafe = typeof userId === "string" && CONSENT_EVIDENCE_SEGMENT_CONTRACT.userId.test(userId) && evidenceRules.userId.test(userId);
  const envelopeIdSafe =
    typeof envelopeId === "string" &&
    envelopeId !== ADAPTER_MISSING_ENVELOPE_ID &&
    CONSENT_EVIDENCE_SEGMENT_CONTRACT.envelopeId.test(envelopeId) &&
    evidenceRules.envelopeId.test(envelopeId);
  if (!userIdSafe || !envelopeIdSafe) {
    // Terminal (400): a missing or placeholder envelope id is refused before any fetch or upload, so no unknown.pdf is written.
    throw new WebhookValidationError(
      `Webhook validation failed: completed envelope ${typeof envelopeId === "string" ? envelopeId.slice(0, 64) : "(non-string id)"} has a userId or envelopeId that cannot name an evidence object`
    );
  }

  // Replay pre-check (P2, external review PR #78): look for an existing
  // consent (kind, external_ref) AFTER the envelope lookup but BEFORE the
  // evidence round-trip. A replayed envelope must not depend on Firma
  // document retention or a live Firma API (replays previously 500ed
  // forever once fetchCompletedDocument stopped succeeding) and must not
  // pay the wasted fetch+upload round-trips. The 23505 catch below remains
  // as the backstop for the concurrent-first-delivery race.
  let alreadyRecorded = false;
  let lookupFault: unknown;
  try {
    alreadyRecorded = await database.hasConsentFor(record.kind, envelopeId);
  } catch (lookupErr) {
    lookupFault = lookupErr;
    // Lookup failure (transient DB issue): fall through to the evidence +
    // insert flow; the insert is still unique-constrained, so correctness
    // is preserved either way. Logged: a PERSISTENT consent-DB fault must
    // not be silent — every replay would pay the full Firma fetch/upload.
    console.warn(`[esign.webhook] replay pre-check failed envelope_id=${envelopeId}; falling through`, lookupErr instanceof Error ? lookupErr.name : "unknown");
  }
  if (alreadyRecorded) {
    console.info(`[esign.webhook] acknowledged replayed envelope envelope_id=${envelopeId} kind=C3_revenue_split`);
    return;
  }

  // Final: the present key cannot read an envelope made with the other kind (test or live). Once the key is right again, the daily check
  // queues a new job.
  if (!esignAdapter.canReopen(record)) {
    // It may be recorded already, so this is worth another try.
    if (lookupFault) throw lookupFault;
    throw new WebhookValidationError(`Webhook validation failed: completed envelope ${envelopeId.slice(0, 64)} was made with a ${record.providerMode} key, and the present key is of the other kind`);
  }

  // The PDF path is abstracted here, but typically bounded to user and envelope
  const pdfPath = `${userId}/${envelopeId}.pdf`;

  // Evidence-before-insert (sprint-10 audit F1): the signed PDF must exist in
  // Storage BEFORE any consent row references it. Fetch the completed
  // document, upload + read-back verify it — any failure throws here, the
  // job route answers 500, the queue repeats the job, and NO consent row is written.
  const pdfBytes = await esignAdapter.fetchCompletedDocument(envelopeId);

  // The fingerprint is that of the stored file, which is the first signed PDF read from the provider's API after the API said the
  // envelope is finished. The provider sends no fingerprint of its own.
  const stored = await esignAdapter.uploadConsentEvidence(pdfPath, pdfBytes);
  const documentSha256 = createHash("sha256").update(stored).digest("hex");

  // 3. Persist the legal consent (C3) using the Database Port
  try {
    await database.submitConsent({
      productId: productId,
      userId: userId, // Used to construct path or extra validation if needed by adapter
      kind: record.kind,
      decision: "given",
      textVersion,
      documentSha256,
      typedName: `Signed via ${provider}`,
      // The signer's address and browser stand in the provider's audit trail. The message only shows those of the provider's server.
      ip: null,
      userAgent: null,
      authProvider: provider,
      externalRef: envelopeId,
      evidencePath: pdfPath
    });
  } catch (caught) {
    // Replay of an already-recorded envelope: the unique (kind, external_ref)
    // index rejects the second row (audit F5). Acknowledge ONLY when the
    // violated constraint is consents_kind_external_ref_uidx. The
    // stored PDF was not touched by this run, so the replay path
    // stays acknowledged-200.
    const e = caught as { code?: unknown; constraint?: unknown; message?: unknown };
    if (
      e?.code === "23505" &&
      (e.constraint === "consents_kind_external_ref_uidx" ||
        (typeof e.message === "string" && e.message.includes("consents_kind_external_ref_uidx")))
    ) {
      console.info(`[esign.webhook] acknowledged replayed envelope envelope_id=${envelopeId} kind=C3_revenue_split`);
      return;
    }
    throw caught instanceof Error ? caught : new Error(String(caught), { cause: caught });
  }

  // 4. The second copy, with another company (ADR 0121). The signature is stored already, so a fault here never fails the job: the daily
  // check makes the copy.
  try {
    await copyAgreement(openSecond(), { path: pdfPath, sha256: documentSha256 }, stored);
  } catch (err) {
    reportPaymentFault(err, { area: "esign.agreement_copies", level: "warning", tags: { path: "after_signing" }, extra: { agreement: pdfPath } });
  }
}
