import { EsignEvidencePort, EsignProviderPort, EsignWebhookPort, CreateEnvelopeCommand, CreateEnvelopeResult, WebhookValidationResult } from "../../domain/esign/esign.port.ts";
import { FirmaAdapter } from "./firma.adapter.ts";
import { EsignSettings, ProviderRoute, ProviderStrategy } from "../../domain/settings/settings.port.ts";
import { MatrixRouter } from "../../infrastructure/matrix_router/matrix_router.ts";
import { reportPaymentFault } from "../../infrastructure/fault_reporter.ts";
import { ESIGN_CONFIG } from "../../config/esign.ts";

export type EsignAdapter = EsignProviderPort & EsignWebhookPort & EsignEvidencePort;

// The listed statuses mean the provider cannot serve any envelope right now: credentials (401, 403), credits (402), request
// timeout (408), rate limit (429). isProviderOutage also treats every 5xx as an outage. Other 4xx concern this request's content.
const PROVIDER_WIDE_STATUSES = new Set([401, 402, 403, 408, 429]);

/** True when a failed send means the provider is down for every creator, so the route is marked down and the router moves on.
 *  Only the provider's own call decides this: the adapter sets `status` on its outage (an HTTP failure, or a transport failure
 *  of its own request, which the Firma adapter reports as 503). A failure with no status is not an outage, so an error from
 *  elsewhere in createEnvelope (for example the agreement PDF fetch from storage) never trips the breaker. */
export function isProviderOutage(err: unknown): boolean {
  const status = (err as { status?: unknown } | null | undefined)?.status;
  return typeof status === "number" && (status >= 500 || PROVIDER_WIDE_STATUSES.has(status));
}

/** The strategy's routes with each provider name trimmed and lowercased, the form the adapter map and the breaker use. A
 *  provider listed more than once in the primary distribution keeps one route carrying the sum of its weights, so its share
 *  of envelopes is what the strategy configured (Sourcery, PR 175). A fallback whose provider is already routed is dropped, so
 *  a provider that already failed in this request is never tried again under another spelling (cubic P1 on PR 170). Blank
 *  names are dropped; an unregistered name still fails when it is resolved. */
export function normalizedRoutes(strategy: ProviderStrategy): ProviderRoute[] {
  const routes = new Map<string, ProviderRoute>();
  for (const route of strategy.distribution) {
    const provider = route.provider.trim().toLowerCase();
    if (provider === "") continue;
    const earlier = routes.get(provider);
    routes.set(provider, earlier ? { ...earlier, weight: earlier.weight + route.weight } : { ...route, provider });
  }
  for (const name of strategy.fallbacks) {
    const provider = name.trim().toLowerCase();
    if (provider === "" || routes.has(provider)) continue;
    routes.set(provider, { provider, weight: 0 });
  }
  return [...routes.values()];
}

export class CompositeEsignAdapter implements EsignAdapter {
  /** Adapter whose webhook validation last succeeded — evidence operations
   * for the current delivery dispatch to that same provider. */
  private validated: EsignAdapter | null = null;

  constructor(
    private strategy: ProviderStrategy,
    private adapterMap: Map<string, EsignAdapter>,
    // The breaker window comes from the tracked e-sign config, not MatrixRouter's built-in default (cubic, PR 170).
    private breakerDownMs: number = ESIGN_CONFIG.breaker_down_ms,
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
    const routes = normalizedRoutes(this.strategy);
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
      } catch (caught) {
        // Every failed send is reported (CLAUDE rule 11). Only a provider-wide outage marks the route down for every creator and
        // moves to the next live route. A request-level failure (for example a 400 for this envelope) would fail on any route,
        // so it is rethrown instead of tripping the shared breaker. A non-Error value is wrapped once, here.
        const err = caught instanceof Error ? caught : new Error(String(caught));
        reportPaymentFault(err, { area: "esign.router", level: "error", tags: { path: "provider_failed", provider: providerName } });
        if (!isProviderOutage(err)) throw err;
        failed.set(providerName, err);
        // markProviderDown does not throw on a failed Redis write: it returns degraded and logs a warning only. A degraded
        // result must be reported here, or the breaker silently fails open and the next request goes to the same provider.
        const marked = await MatrixRouter.markProviderDown("esign", "global_esign", providerName, this.breakerDownMs).catch((markErr: unknown) => {
          reportPaymentFault(markErr, { area: "esign.router", level: "error", tags: { path: "breaker_mark_failed", provider: providerName } });
          return null;
        });
        if (marked?.degraded) {
          reportPaymentFault(new Error(`breaker state for '${providerName}' was not saved; the next request may route to it again`), {
            area: "esign.router",
            level: "error",
            tags: { path: "breaker_mark_failed", provider: providerName },
          });
        }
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
    // With one provider, its own failure is already reported as provider_failed and says the same, so there is no second event.
    if (routerError === undefined && failed.size === 1) return error;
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
    // No adapter is registered, so no sender was verified: 401 (unauthenticated). A 400 here would be read as a post-authentication
    // reject and quarantined, which writes an audit row for an unverified sender (external review PR #78).
    return failure ?? { isValid: false, error: "No provider could validate this webhook signature.", httpStatus: 401 };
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
  // Blank names (a trailing comma in ESIGN_FALLBACKS) are dropped by normalizedRoutes, so they are not unknown providers.
  const unknown = configured.filter((name) => name.trim() !== "" && !availableAdapters.has(name.trim().toLowerCase()));
  if (unknown.length > 0) {
    // A typo in ESIGN_PRIMARY_PROVIDER or ESIGN_FALLBACKS is caught when the adapter is built: per envelope
    // (create_esign_envelope.ts) and per webhook (process_esign_webhook.ts), not at startup. No startup check exists yet.
    const error = new Error(`E-sign provider(s) not registered: ${unknown.join(", ")}`);
    reportPaymentFault(error, { area: "esign.router", level: "error", tags: { path: "provider_not_registered" } });
    throw error;
  }
  return new CompositeEsignAdapter(settings.strategy, availableAdapters);
}
