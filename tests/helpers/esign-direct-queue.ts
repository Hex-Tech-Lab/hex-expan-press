import type { EsignEvidenceQueue } from "../../src/domain/esign/evidence_queue.ts";
import { completeEsignEnvelopeUseCase } from "../../src/use_cases/complete_esign_envelope.ts";
import { processEsignWebhookUseCase, type ProcessEsignWebhookRequest } from "../../src/use_cases/process_esign_webhook.ts";

type Settings = Parameters<typeof completeEsignEnvelopeUseCase>[1];
type Database = Parameters<typeof completeEsignEnvelopeUseCase>[2];

/** A queue that runs the evidence job at once, in the same call. */
export const directQueue = (settings: Settings, database: Database): EsignEvidenceQueue => ({
  enqueue: (job) => completeEsignEnvelopeUseCase(JSON.parse(JSON.stringify(job)), settings, database),
});

/** The webhook followed by its evidence job, as one call. */
export const webhookThenJob = (request: ProcessEsignWebhookRequest, settings: Settings, database: Database): Promise<void> =>
  processEsignWebhookUseCase(request, settings, directQueue(settings, database));
