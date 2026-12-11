import { SettingsRegistryPort } from "../domain/settings/settings.port.ts";
import { EsignLegalNameUnavailableError } from "../domain/esign/legal_name_unavailable.ts";
import { createEsignAdapter } from "../adapters/esign/esign.factory.ts";
import { getSupabaseAdmin } from "../../payments/src/supabase_admin.ts";
import { consentTextVersion } from "../../payments/src/settings_registry.ts";
import { reportPaymentFault } from "../../payments/src/fault_reporter.ts";
import { ESIGN_CONFIG } from "../config/esign.ts";

export { EsignLegalNameUnavailableError };

interface CreateEsignEnvelopeRequest {
  productId: string;
  userId: string;
  userEmail: string;
  hostUrl: string; // e.g., https://expanpress.com
}

interface CreateEsignEnvelopeResponse {
  signUrl: string;
}

type ServiceRoleClient = NonNullable<Awaited<ReturnType<typeof getSupabaseAdmin>>>;

/**
 * Resolve the signer's real legal name. Priority:
 * 1. The typed name from the signed C1 Data Accuracy consent (validated first+last there).
 * 2. Auth user metadata name.
 * Returns null when neither holds a first and last name. The caller refuses the envelope; the email is never the legal name.
 */
function resolveCreatorName(typedName: string | null | undefined, metaName: string | null | undefined): string | null {
  const clean = (s?: string | null) => (s || "").trim();
  const candidate = clean(typedName) || clean(metaName);
  if (candidate && candidate.split(/\s+/).length >= 2) return candidate;
  return null;
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Reads the C1 typed name and the auth metadata name. A failed read is retried up to ESIGN_CONFIG.legal_name_lookup_attempts
 * in total (ADR 0072, D3). When every attempt fails, the failure is reported to Sentry and raised as a retryable error, and
 * the creator's email is never used in its place.
 */
async function lookupLegalNameSources(
  supabase: ServiceRoleClient,
  req: CreateEsignEnvelopeRequest,
): Promise<{ typedName: string | null; metaName: string | null }> {
  const attempts = ESIGN_CONFIG.legal_name_lookup_attempts;
  let lastCause: unknown = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const { data: consents, error: consentErr } = await supabase
        .from("consents")
        .select("typed_name")
        .eq("product_id", req.productId)
        .eq("kind", "C1_data_accuracy")
        .eq("decision", "given")
        .order("signed_at", { ascending: false })
        .limit(1);
      if (consentErr) throw new Error(`C1 typed-name lookup failed: ${consentErr.message}`, { cause: consentErr });
      const typedName = consents?.[0]?.typed_name ?? null;
      const { data: userData, error: userErr } = await supabase.auth.admin.getUserById(req.userId);
      if (userErr) throw new Error(`user metadata lookup failed: ${userErr.message}`, { cause: userErr });
      const metaName = (userData?.user?.user_metadata as Record<string, string> | undefined)?.name ?? null;
      return { typedName, metaName };
    } catch (cause) {
      lastCause = cause;
      const reason = cause instanceof Error ? cause.message : "unknown error";
      if (attempt < attempts) {
        // Every retry is logged with its attempt number and reason (no silent retry). The next attempt follows the pause.
        reportPaymentFault(cause, {
          area: "esign.create",
          level: "warning",
          tags: { path: "legal_name_lookup_retry", provider: "firma" },
          extra: { productId: req.productId, attempt, attempts, reason },
        });
        await pause(ESIGN_CONFIG.legal_name_lookup_retry_delay_ms);
      }
    }
  }
  const failure = new EsignLegalNameUnavailableError(
    `legal-name lookup failed for product ${req.productId} after ${attempts} attempts: ${lastCause instanceof Error ? lastCause.message : "unknown error"}`,
    { cause: lastCause },
  );
  reportPaymentFault(failure, {
    area: "esign.create",
    tags: { path: "legal_name_lookup_failed", provider: "firma", reason: "retries_exhausted" },
    extra: { productId: req.productId, attempts, reason: lastCause instanceof Error ? lastCause.message : "unknown error" },
  });
  throw failure;
}

export async function createEsignEnvelopeUseCase(
  req: CreateEsignEnvelopeRequest,
  settingsRegistry: SettingsRegistryPort
): Promise<CreateEsignEnvelopeResponse> {
  // 1. Load configuration from settings registry (no hardcoded templates)
  const settings = await settingsRegistry.getPortalSettings();

  // 2. Resolve the creator's legal name (server-side, service role)
  const supabase = await getSupabaseAdmin();
  // Null means SUPABASE_URL/SUPABASE_SECRET_KEY are unset; fail closed so we never send a
  // legal revenue-split envelope with the creator's raw email as the legal name.
  if (!supabase) throw new Error("service-role Supabase client unconfigured");

  const { typedName, metaName } = await lookupLegalNameSources(supabase, req);
  const creatorName = resolveCreatorName(typedName, metaName);
  if (creatorName === null) {
    // Both lookups succeeded and neither holds a first and last name. Not retryable: a retry reads the same data.
    const missing = new Error(`no two-part legal name for product ${req.productId}; the envelope is not sent with the email as the legal name`);
    reportPaymentFault(missing, { area: "esign.create", tags: { path: "legal_name_missing", provider: "firma" }, extra: { productId: req.productId } });
    throw missing;
  }

  // 3. Instantiate the correct provider via cascade/factory
  const esignProvider = createEsignAdapter(settings.esign);

  // 4. Build the provider-agnostic domain command
  const command = {
    agreementPath: settings.esign.revenueSplitDocumentPath,
    agreementTitle: settings.esign.agreementTitle,
    signers: [{ email: req.userEmail, name: creatorName }],
    // textVersion is snapshotted now: the webhook records the version the creator was shown,
    // even if the registry version changes during the signing window.
    metadata: { productId: req.productId, userId: req.userId, creatorName, textVersion: consentTextVersion() },
    redirectUrl: `${req.hostUrl}/creator/consents/esign_done`,
    webhookUrl: `${req.hostUrl}/api/esign/webhook` // Completely abstracts the vendor
  };

  // 5. Execute through the port interface
  const result = await esignProvider.createEnvelope(command);

  return {
    signUrl: result.signUrl
  };
}
