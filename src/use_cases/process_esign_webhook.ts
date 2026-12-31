import { SettingsRegistryPort } from "../domain/settings/settings.port.ts";
import { createEsignAdapter } from "../adapters/esign/esign.factory.ts";
import { WebhookValidationError } from "../domain/webhook/webhook_errors.ts";
import type { EsignEvidenceQueue } from "../domain/esign/evidence_queue.ts";

export interface ProcessEsignWebhookRequest {
  body: string;
  headers: Record<string, string | string[] | undefined>;
  ip: string;
  userAgent: string;
}

/**
 * Checks who sent the message and queues the work of a finished envelope (complete_esign_envelope.ts). The provider waits only a few
 * seconds and gives up after three tries, so nothing slow runs here. When the queue does not accept the job this throws, the route
 * answers 5xx and the provider delivers again.
 */
export async function processEsignWebhookUseCase(req: ProcessEsignWebhookRequest, settingsRegistry: SettingsRegistryPort, queue: EsignEvidenceQueue): Promise<void> {
  const settings = await settingsRegistry.getPortalSettings();
  const validation = createEsignAdapter(settings.esign).parseAndValidateWebhook(req.body, req.headers);
  if (!validation.isValid || !validation.event) {
    // httpStatus hint (401 unauthenticated / 400 post-auth) flows to the route,
    // which must NOT quarantine unauthenticated rejects.
    throw new WebhookValidationError(`Webhook validation failed: ${validation.error}`, validation.httpStatus ?? 400);
  }
  if (validation.event.eventType !== "envelope.completed") return;
  if (!validation.providerName) throw new Error("the e-sign adapter validated a delivery without naming its provider");
  await queue.enqueue({ provider: validation.providerName, envelopeId: validation.event.envelopeId, ip: req.ip, userAgent: req.userAgent }, "webhook");
}
