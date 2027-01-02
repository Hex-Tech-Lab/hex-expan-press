import { z } from "zod";
import { SettingsRegistryPort } from "../domain/settings/settings.port.ts";
import { createEsignAdapter, type CompositeEsignAdapter } from "../adapters/esign/esign.factory.ts";
import { ESIGN_CONFIG } from "../config/esign.ts";
import { getSupabaseAdmin } from "../../payments/src/supabase_admin.ts";
import type { DraftEnvelope, Signer } from "../domain/esign/esign.port.ts";
import { AgreementNotReadyError } from "../domain/esign/agreement_not_ready.ts";
import type { EsignEnvelopeRecord, EsignEnvelopeStore, SentAgreement } from "../domain/esign/envelope_store.ts";
import { isFullLegalName } from "../domain/esign/legal_name.ts";
import { SignerEmailUnavailableError } from "../domain/esign/signer_email_unavailable.ts";
import { SignerNameUnavailableError } from "../domain/esign/signer_name_unavailable.ts";
import { reportPaymentFault } from "../infrastructure/fault_reporter.ts";
import { consentTextVersion } from "../../payments/src/settings_registry.ts";
import { strictChainHead, type ConsentChainRow } from "../../web/src/lib/consent-chain.ts";

interface CreateEsignEnvelopeRequest {
  productId: string;
  userId: string;
  userEmail: string;
  hostUrl: string; // e.g., https://expanpress.com
}

interface CreateEsignEnvelopeResponse {
  signUrl: string;
}

type C1Row = ConsentChainRow & { typed_name: string | null; signed_by: string };
/** More confirmations of one book than this are a fault, and a cut list could show a replaced one as standing. */
const C1_ROWS_MAX = 500;

/**
 * The name typed when signing the C1 (Data Accuracy) that stands for this book, read with the service role. It is the only source: an
 * email address or a sign-in profile name is never put on the agreement (ADR 0108 D3). Which one stands is decided as in the checkout
 * and the launch check: by what replaces what (strictChainHead), never by the time. When another person gave it, that person signs the
 * agreement, also when this user confirmed the answers before. A failed read is repeated up to `attempts` times.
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
        .select("id, kind, decision, product_id, supersedes, supersedes_ids, typed_name, signed_by")
        .eq("product_id", productId)
        .eq("kind", "C1_data_accuracy")
        .limit(C1_ROWS_MAX);
      if (error) throw new Error(error.message, { cause: error });
      if (!data) throw new Error("the consents read returned neither rows nor an error");
      if (data.length >= C1_ROWS_MAX) throw new Error("the list of C1 consents may be cut");
      const standing = strictChainHead(data as C1Row[], productId, "C1_data_accuracy");
      const name = standing?.decision === "given" ? String(standing.typed_name ?? "").trim() : "";
      if (standing?.decision === "given" && standing.signed_by !== userId) {
        throw new SignerNameUnavailableError("other_person", "another person gave the C1 that stands for the book", { cause: failure });
      }
      if (!isFullLegalName(name)) throw new SignerNameUnavailableError("missing", "no single C1 stands for the book, given with a full legal name", { cause: failure });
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
async function prepare({ productId, userId, userEmail }: CreateEsignEnvelopeRequest, settingsRegistry: SettingsRegistryPort, envelopes: EsignEnvelopeStore) {
  try {
    // The provider mails the agreement to this address. The caller passes an empty one when the account has none.
    if (!z.email().safeParse(userEmail).success) throw new SignerEmailUnavailableError("the signer's account has no usable email address");
    const { esign } = await settingsRegistry.getPortalSettings();
    const creatorName = await readSignerName(productId, userId, esign.signerNameReadAttempts);
    const agreement = await envelopes.readAgreement(productId);
    if (!agreement) throw new AgreementNotReadyError(`no agreement is recorded for product ${productId} (scripts/ops/record_agreement.ts)`);
    return { esign, creatorName, agreement };
  } catch (caught) {
    const err = caught instanceof Error ? caught : new Error(String(caught), { cause: caught });
    reportPaymentFault(err, { area: "esign.prepare", level: "error" });
    throw err;
  }
}

/**
 * The earlier agreement with the same wording that still stands for this signer, so that a second request (another tab, a click after a
 * slow page) opens it again and mails no second one. A fault stops the request: with the answer unknown, a second contract could go out.
 * Two requests within the moment before the first is sent are not told apart.
 */
async function findStanding(
  of: Pick<EsignEnvelopeRecord, "kind" | "productId" | "signerId" | "textVersion"> & SentAgreement,
  signer: Signer,
  envelopes: EsignEnvelopeStore,
  esignProvider: CompositeEsignAdapter,
) {
  try {
    const since = new Date(Date.now() - ESIGN_CONFIG.envelope_lifetime_hours * 3_600_000);
    const counts = (record: EsignEnvelopeRecord) => esignProvider.forProvider(record.provider).canReopen(record);
    for (const record of await envelopes.listUnsigned(of, since, counts)) {
      const earlier = await esignProvider.forProvider(record.provider).reopen(record, signer);
      if (earlier.state === "unreadable") return null; // reported; the next one would be asked in the same way
      if (earlier.state !== "none") return earlier;
    }
    return null;
  } catch (caught) {
    const err = caught instanceof Error ? caught : new Error(String(caught), { cause: caught });
    reportPaymentFault(err, { area: "esign.prepare", level: "error", tags: { path: "earlier_envelope" } });
    throw err;
  }
}

export async function createEsignEnvelopeUseCase(
  req: CreateEsignEnvelopeRequest,
  settingsRegistry: SettingsRegistryPort,
  envelopes: EsignEnvelopeStore,
): Promise<CreateEsignEnvelopeResponse> {
  // 1. Settings, the creator's legal name and the agreement recorded for this book
  const { esign, creatorName, agreement } = await prepare(req, settingsRegistry, envelopes);

  // 2. Instantiate the correct provider via cascade/factory
  const esignProvider = createEsignAdapter(esign);

  // 3. Build the provider-agnostic domain command. The wording version is read now, so the record holds the version the creator is
  // shown even if the registry changes during the signing window.
  const envelope = {
    kind: "C3_revenue_split",
    productId: req.productId,
    signerId: req.userId,
    textVersion: consentTextVersion(),
    documentSha256: agreement.documentSha256,
    creatorSplitPct: agreement.creatorSplitPct,
  } as const;
  const signer = { email: req.userEmail, name: creatorName };
  const redirectUrl = `${req.hostUrl}/creator/consents/esign_done?product=${encodeURIComponent(req.productId)}`;

  // 4. One agreement at a time. A signed one whose record is still on its way shows the page that says so.
  const standing = await findStanding(envelope, signer, envelopes, esignProvider);
  if (standing) return { signUrl: standing.state === "open" ? standing.signUrl : redirectUrl };

  const command = {
    agreementPath: agreement.documentPath,
    agreementSha256: agreement.documentSha256,
    signers: [signer],
    title: `${agreement.title} — ${creatorName}`,
    redirectUrl,
    recordBeforeSend: (draft: DraftEnvelope) => envelopes.saveEnvelope({ ...draft, ...envelope }),
  };

  // 5. Execute through the port interface
  const result = await esignProvider.createEnvelope(command);

  return {
    signUrl: result.signUrl
  };
}
