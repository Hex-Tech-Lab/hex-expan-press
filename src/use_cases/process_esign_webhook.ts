import { SettingsRegistryPort } from "../domain/settings/settings.port.ts";
import { createEsignAdapter } from "../adapters/esign/esign.factory.ts";
import { ConsentDatabasePort } from "../domain/governance/consent.port.ts";
import { WebhookValidationError } from "../domain/webhook/webhook_errors.ts";
import { createHash } from "node:crypto";
import type { EsignEnvelopeStore } from "../domain/esign/envelope_store.ts";
import { consentEvidencePathRules, CONSENT_EVIDENCE_SEGMENT_CONTRACT } from "../../payments/src/settings_registry.ts";

/** The id the Firma adapter substitutes when a completed payload carries no signing_request id (firma.adapter.ts, completed-event mapping). Not a real envelope. */
const ADAPTER_MISSING_ENVELOPE_ID = "unknown";

export interface ProcessEsignWebhookRequest {
  body: string;
  headers: Record<string, string | string[] | undefined>;
  ip: string;
  userAgent: string;
}

export async function processEsignWebhookUseCase(
  req: ProcessEsignWebhookRequest,
  settingsRegistry: SettingsRegistryPort,
  database: ConsentDatabasePort & EsignEnvelopeStore
): Promise<void> {
  const settings = await settingsRegistry.getPortalSettings();
  const esignAdapter = createEsignAdapter(settings.esign);

  // 1. Validate and Parse Webhook (Provider-agnostic)
  const validation = esignAdapter.parseAndValidateWebhook(req.body, req.headers);
  if (!validation.isValid || !validation.event) {
    // httpStatus hint (401 unauthenticated / 400 post-auth) flows to the route,
    // which must NOT quarantine unauthenticated rejects.
    throw new WebhookValidationError(`Webhook validation failed: ${validation.error}`, validation.httpStatus ?? 400);
  }

  const { event } = validation;

  // 2. Map domain event to governance actions
  if (event.eventType === "envelope.completed") {
    const envelopeId = event.envelopeId;
    const provider = validation.providerName;
    if (!provider) throw new Error("the e-sign adapter validated a delivery without naming its provider");

    // Book, person and wording come from my own record, written before the envelope was sent. The message is only the signal that the
    // envelope is finished. A failed read throws (500, the provider delivers again).
    const record = envelopeId === ADAPTER_MISSING_ENVELOPE_ID ? null : await database.findEnvelope(provider, envelopeId);
    if (!record) {
      // Terminal (400), quarantined and reported by the route: nothing says whose signature this is, so no consent may be recorded.
      throw new WebhookValidationError(`Webhook validation failed: completed envelope ${String(envelopeId).slice(0, 64)} was never recorded here`);
    }
    const { productId, signerId: userId, textVersion } = record;

    // Path gate (F-07): userId and envelopeId become the Storage object path `<userId>/<envelopeId>.pdf`, and the
    // upload runs with service_role and x-upsert. Refuse any value that cannot name an evidence object BEFORE a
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
    try {
      alreadyRecorded = await database.hasConsentFor(record.kind, envelopeId);
    } catch (lookupErr) {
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

    // The PDF path is abstracted here, but typically bounded to user and envelope
    const pdfPath = `${userId}/${envelopeId}.pdf`;

    // Evidence-before-insert (sprint-10 audit F1): the signed PDF must exist in
    // Storage BEFORE any consent row references it. Fetch the completed
    // document, upload + read-back verify it — any failure throws here, the
    // route answers 500, Firma retries, and NO consent row is written. The
    // previous phantom path (`pdfPath` persisted without an upload) is gone.
    const pdfBytes = await esignAdapter.fetchCompletedDocument(envelopeId);

    // The fingerprint of what was signed is computed from the final signed PDF itself, which the adapter reads from the provider's API
    // only after the API says the envelope is finished. The provider sends no fingerprint of its own.
    const documentSha256 = createHash("sha256").update(pdfBytes).digest("hex");

    await esignAdapter.uploadConsentEvidence(pdfPath, pdfBytes);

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
        ip: req.ip,
        userAgent: req.userAgent,
        authProvider: provider,
        externalRef: envelopeId,
        evidencePath: pdfPath
      });
    } catch (err) {
      // Replay of an already-recorded envelope: the unique (kind, external_ref)
      // index rejects the second row (audit F5). Acknowledge ONLY when the
      // violated constraint is consents_kind_external_ref_uidx. Storage upsert
      // semantics make the preceding re-upload idempotent, so the replay path
      // stays acknowledged-200.
      const e = err as { code?: unknown; constraint?: unknown; message?: unknown };
      if (
        e?.code === "23505" &&
        (e.constraint === "consents_kind_external_ref_uidx" ||
          (typeof e.message === "string" && e.message.includes("consents_kind_external_ref_uidx")))
      ) {
        console.info(`[esign.webhook] acknowledged replayed envelope envelope_id=${envelopeId} kind=C3_revenue_split`);
        return;
      }
      throw err;
    }
  }
}
