import { z } from "zod";
import { SettingsRegistryPort } from "../domain/settings/settings.port.ts";
import { createEsignAdapter } from "../adapters/esign/esign.factory.ts";
import { getSupabaseAdmin } from "../../payments/src/supabase_admin.ts";
import type { DraftEnvelope } from "../domain/esign/esign.port.ts";
import type { EsignEnvelopeStore } from "../domain/esign/envelope_store.ts";
import { isFullLegalName } from "../domain/esign/legal_name.ts";
import { SignerNameUnavailableError } from "../domain/esign/signer_name_unavailable.ts";
import { reportPaymentFault } from "../infrastructure/fault_reporter.ts";
import { consentTextVersion } from "../../payments/src/settings_registry.ts";

interface CreateEsignEnvelopeRequest {
  productId: string;
  userId: string;
  userEmail: string;
  hostUrl: string; // e.g., https://expanpress.com
}

interface CreateEsignEnvelopeResponse {
  signUrl: string;
}

/**
 * The name this user typed when signing C1 (Data Accuracy), read with the service role. It is the only source: an email address or a
 * sign-in profile name is never put on the agreement (ADR 0108 D3), and neither is the name of another user linked to the same
 * creator. Only the user's latest C1 counts, so a name from a consent they later refused is not used. A failed read is repeated up to
 * `attempts` times.
 */
async function readSignerName(productId: string, userId: string, attempts: number): Promise<string> {
  // A wrong setting is a setup fault, not a missing name: the creator must not be asked to try again.
  if (!Number.isInteger(attempts) || attempts < 1) throw new Error(`signerNameReadAttempts must be a positive integer, got ${attempts}`);
  const supabase = await getSupabaseAdmin();
  if (!supabase) throw new Error("service-role Supabase client unconfigured");

  let failure: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const { data, error } = await supabase
        .from("consents")
        .select("typed_name, decision")
        .eq("product_id", productId)
        .eq("signed_by", userId)
        .eq("kind", "C1_data_accuracy")
        .order("signed_at", { ascending: false })
        .order("id", { ascending: false })
        .limit(1);
      if (error) throw new Error(error.message, { cause: error });
      if (!data) throw new Error("the consents read returned neither rows nor an error");
      const name = data[0]?.decision === "given" ? String(data[0].typed_name ?? "").trim() : "";
      if (!isFullLegalName(name)) throw new SignerNameUnavailableError("missing", "the latest C1 consent of this user is not given with a full legal name", { cause: failure });
      if (failure !== undefined) {
        reportPaymentFault(new Error(`the signer's name was read only at attempt ${attempt} of ${attempts}`, { cause: failure }), { area: "esign.prepare", level: "warning" });
      }
      return name;
    } catch (err) {
      if (err instanceof SignerNameUnavailableError) throw err;
      failure = err;
      // Sentry gets one report at the end, with the last failed read as its cause: a warning when a name was found, an error when not.
      console.warn(`[esign] reading the signer's name failed, attempt ${attempt} of ${attempts}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  throw new SignerNameUnavailableError("unreadable", `the signed C1 consent could not be read in ${attempts} attempts`, { cause: failure });
}

/** Everything needed before the provider is called. A fault here is reported here: the e-sign router reports only its own. */
async function prepare({ productId, userId, userEmail }: CreateEsignEnvelopeRequest, settingsRegistry: SettingsRegistryPort) {
  try {
    // The provider mails the agreement to this address. The caller passes an empty one when the account has none.
    if (!z.email().safeParse(userEmail).success) throw new Error("the signer's account has no usable email address");
    const { esign } = await settingsRegistry.getPortalSettings();
    return { esign, creatorName: await readSignerName(productId, userId, esign.signerNameReadAttempts) };
  } catch (caught) {
    const err = caught instanceof Error ? caught : new Error(String(caught), { cause: caught });
    reportPaymentFault(err, { area: "esign.prepare", level: "error" });
    throw err;
  }
}

export async function createEsignEnvelopeUseCase(
  req: CreateEsignEnvelopeRequest,
  settingsRegistry: SettingsRegistryPort,
  envelopes: EsignEnvelopeStore,
): Promise<CreateEsignEnvelopeResponse> {
  // 1. Settings (no hardcoded templates) and the creator's legal name
  const { esign, creatorName } = await prepare(req, settingsRegistry);

  // 2. Instantiate the correct provider via cascade/factory
  const esignProvider = createEsignAdapter(esign);

  // 3. Build the provider-agnostic domain command. The wording version is read now, so the record holds the version the creator is
  // shown even if the registry changes during the signing window.
  const textVersion = consentTextVersion();
  const command = {
    agreementPath: esign.revenueSplitDocumentPath,
    signers: [{ email: req.userEmail, name: creatorName }],
    title: `Creator Revenue-Split Agreement — ${creatorName}`,
    redirectUrl: `${req.hostUrl}/creator/consents/esign_done?product=${encodeURIComponent(req.productId)}`,
    recordBeforeSend: (draft: DraftEnvelope) =>
      envelopes.saveEnvelope({ ...draft, kind: "C3_revenue_split", productId: req.productId, signerId: req.userId, textVersion }),
  };

  // 4. Execute through the port interface
  const result = await esignProvider.createEnvelope(command);

  return {
    signUrl: result.signUrl
  };
}
