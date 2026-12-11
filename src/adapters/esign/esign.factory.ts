import { EsignEvidencePort, EsignProviderPort, EsignWebhookPort, CreateEnvelopeCommand, CreateEnvelopeResult, WebhookValidationResult } from "../../domain/esign/esign.port.ts";
import { FirmaAdapter } from "./firma.adapter.ts";
import { EsignSettings } from "../../domain/settings/settings.port.ts";
import { reportPaymentFault } from "../../../payments/src/fault_reporter.ts";

export type EsignAdapter = EsignProviderPort & EsignWebhookPort & EsignEvidencePort;

/** Every e-sign provider this build can use, keyed by its settings name. Phase 1 registers Firma only. A provider added later
 *  is registered here and nowhere else. */
const REGISTERED_PROVIDERS = new Map<string, () => EsignAdapter>([["firma", () => new FirmaAdapter()]]);

/**
 * Single-provider e-sign adapter. It delegates to one provider, and keeps the evidence guard: evidence operations are only
 * available after that provider has validated a webhook. The guard stops evidence being fetched for an event nobody verified.
 */
export class SingleProviderEsignAdapter implements EsignAdapter {
  private validated = false;

  constructor(private readonly provider: EsignAdapter) {}

  createEnvelope(command: CreateEnvelopeCommand): Promise<CreateEnvelopeResult> {
    return this.provider.createEnvelope(command);
  }

  parseAndValidateWebhook(body: string, headers: Record<string, string | string[] | undefined>): WebhookValidationResult {
    // The first failure result is returned as is, so its httpStatus hint (401 unauthenticated, 400 post-auth) reaches the route.
    const result = this.provider.parseAndValidateWebhook(body, headers);
    if (result.isValid) this.validated = true;
    return result;
  }

  fetchCompletedDocument(envelopeId: string): Promise<Uint8Array> {
    this.requireValidated();
    return this.provider.fetchCompletedDocument(envelopeId);
  }

  uploadConsentEvidence(objectPath: string, bytes: Uint8Array): Promise<void> {
    this.requireValidated();
    return this.provider.uploadConsentEvidence(objectPath, bytes);
  }

  private requireValidated(): void {
    if (!this.validated) {
      throw new Error("No e-sign provider validated this webhook — evidence operations are unavailable");
    }
  }
}

export function createEsignAdapter(settings: EsignSettings): EsignAdapter {
  // Single mode: the primary provider is the only route. The fallbacks setting is not read here.
  const names = [...new Set(settings.strategy.distribution.map((route) => route.provider.toLowerCase()))];
  if (names.length !== 1) {
    const error = new Error(`E-sign single-provider mode needs exactly one primary provider; ${names.length} configured`);
    reportPaymentFault(error, { area: "esign.router", level: "error", tags: { path: "provider_not_single" } });
    throw error;
  }
  const [name] = names;
  const make = REGISTERED_PROVIDERS.get(name);
  if (!make) {
    // A typo in ESIGN_PRIMARY_PROVIDER is caught when the adapter is built: per envelope (create_esign_envelope.ts) and per
    // webhook (process_esign_webhook.ts), not at startup. No startup check exists yet.
    const error = new Error(`E-sign provider(s) not registered: ${name}`);
    reportPaymentFault(error, { area: "esign.router", level: "error", tags: { path: "provider_not_registered" } });
    throw error;
  }
  return new SingleProviderEsignAdapter(make());
}
