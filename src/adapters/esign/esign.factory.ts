import { EsignEvidencePort, EsignProviderPort, EsignWebhookPort, CreateEnvelopeCommand, CreateEnvelopeResult, WebhookValidationResult } from "../../domain/esign/esign.port.ts";
import { FirmaAdapter } from "./firma.adapter.ts";
import { EsignSettings, ProviderRoute, ProviderStrategy } from "../../domain/settings/settings.port.ts";
import { MatrixRouter } from "../../infrastructure/matrix_router/matrix_router.ts";
import { reportPaymentFault } from "../../../payments/src/fault_reporter.ts";

export type EsignAdapter = EsignProviderPort & EsignWebhookPort & EsignEvidencePort;

export class CompositeEsignAdapter implements EsignAdapter {
  /** Adapter whose webhook validation last succeeded — evidence operations
   * for the current delivery dispatch to that same provider. */
  private validated: EsignAdapter | null = null;

  constructor(
    private strategy: ProviderStrategy,
    private adapterMap: Map<string, EsignAdapter>
  ) {}

  private resolveAdapter(name: string): EsignAdapter {
    const adapter = this.adapterMap.get(name.toLowerCase());
    if (!adapter) throw new Error(`Provider ${name} is not registered in the factory.`);
    return adapter;
  }

  private requireValidated(): EsignAdapter {
    if (!this.validated) {
      throw new Error("No e-sign provider validated this webhook — evidence operations are unavailable");
    }
    return this.validated;
  }

  async createEnvelope(command: CreateEnvelopeCommand): Promise<CreateEnvelopeResult> {
    // One decision point: MatrixRouter. Primary routes carry their weight. Fallbacks are weight-0 cascade routes, used only when
    // every primary route is unavailable. Within this request, a provider that failed is excluded, so it is never retried. The
    // router is still consulted on each attempt: if the breaker cannot be read on a later attempt, the cascade ends with an error
    // (reported), it does not continue. Across requests, a failed send is marked down in the breaker. The loop is bounded by
    // the route count, so it cannot spin.
    const routes: ProviderRoute[] = [
      ...this.strategy.distribution,
      ...this.strategy.fallbacks.map((provider) => ({ provider, weight: 0 })),
    ];
    const failed = new Map<string, unknown>();
    for (let attempt = 0; attempt < routes.length; attempt++) {
      const live = routes.filter((route) => !failed.has(route.provider));
      if (live.length === 0) break;
      let providerName: string;
      try {
        providerName = await MatrixRouter.getNextProvider("esign", "global_esign", live);
      } catch (routerError) {
        // Every live route is marked down, or the breaker store cannot be read. Fail loud. Never fall back to a route the breaker took out.
        throw this.allProvidersFailed(failed, routerError);
      }
      try {
        return await this.resolveAdapter(providerName).createEnvelope(command);
      } catch (err) {
        // A failed send is reported (CLAUDE rule 11), and the router moves on to the next live route.
        reportPaymentFault(err, { area: "esign.router", level: "error", tags: { path: "provider_failed", provider: providerName } });
        failed.set(providerName, err);
        await MatrixRouter.markProviderDown("esign", "global_esign", providerName).catch((markErr: unknown) => {
          reportPaymentFault(markErr, { area: "esign.router", level: "error", tags: { path: "breaker_mark_failed", provider: providerName } });
        });
      }
    }
    throw this.allProvidersFailed(failed);
  }

  private allProvidersFailed(failed: Map<string, unknown>, routerError?: unknown): Error {
    const describe = (e: unknown) => (e instanceof Error ? e.message : String(e));
    const entries = [...failed.entries()];
    const detail = entries.map(([provider, e]) => `${provider}: ${describe(e)}`).join("; ");
    const router = routerError === undefined ? "" : `${detail ? "; " : ""}router: ${describe(routerError)}`;
    const causes = [...entries.map(([, e]) => e), ...(routerError === undefined ? [] : [routerError])];
    const error = new Error(`All configured esign providers failed (${detail}${router})`, {
      cause: new AggregateError(causes, "All esign providers failed"),
    });
    // No e-sign route succeeded (every provider failed, or the router itself errored): the creator cannot sign, so this is reported before it is thrown.
    // A router error is tagged apart from provider exhaustion, so a breaker outage is not read as every provider failing.
    reportPaymentFault(error, { area: "esign.router", level: "error", tags: { path: routerError === undefined ? "all_providers_failed" : "router_failed" } });
    return error;
  }

  parseAndValidateWebhook(body: string, headers: Record<string, string | string[] | undefined>): WebhookValidationResult {
    // First failure result is returned AS-IS (not replaced by a generic blob):
    // its httpStatus hint (401 unauthenticated vs 400 post-auth) must survive
    // to the use case/route, or signature failures would be misclassified 400s.
    let failure: WebhookValidationResult | undefined;
    for (const adapter of this.adapterMap.values()) {
      const result = adapter.parseAndValidateWebhook(body, headers);
      if (result.isValid) {
        this.validated = adapter;
        return result;
      }
      failure ??= result;
    }
    return failure ?? { isValid: false, error: "No provider could validate this webhook signature." };
  }

  fetchCompletedDocument(envelopeId: string): Promise<Uint8Array> {
    return this.requireValidated().fetchCompletedDocument(envelopeId);
  }

  uploadConsentEvidence(objectPath: string, bytes: Uint8Array): Promise<void> {
    return this.requireValidated().uploadConsentEvidence(objectPath, bytes);
  }
}

export function createEsignAdapter(settings: EsignSettings): EsignAdapter {
  const availableAdapters = new Map<string, EsignAdapter>();
  availableAdapters.set("firma", new FirmaAdapter());
  // availableAdapters.set("docusign", new DocusignAdapter());
  
  const configured = [...settings.strategy.distribution.map((r) => r.provider), ...settings.strategy.fallbacks];
  const unknown = configured.filter((name) => !availableAdapters.has(name.toLowerCase()));
  if (unknown.length > 0) {
    // A typo in ESIGN_PRIMARY_PROVIDER or ESIGN_FALLBACKS is caught when the adapter is built. That happens per envelope
    // (create_esign_envelope.ts), not at startup, so the failure surfaces during a send. No startup check exists yet.
    const error = new Error(`E-sign provider(s) not registered: ${unknown.join(", ")}`);
    reportPaymentFault(error, { area: "esign.router", level: "error", tags: { path: "provider_not_registered" } });
    throw error;
  }
  return new CompositeEsignAdapter(settings.strategy, availableAdapters);
}
