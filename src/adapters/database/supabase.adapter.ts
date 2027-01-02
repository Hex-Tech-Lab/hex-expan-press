import { z } from "zod";
import type { SupabaseClient } from "@supabase/supabase-js";
import { getSupabaseAdmin } from "../../../payments/src/supabase_admin.ts";
import { ConsentDatabasePort, SubmitConsentCommand } from "../../domain/governance/consent.port.ts";
import { ESIGN_CONFIG } from "../../config/esign.ts";
import type { AgreementFiles, SignedAgreement } from "../../domain/esign/agreement_files.ts";
import type { EnvelopeRef, EsignEnvelopeRecord, EsignEnvelopeStore, ProductAgreement, SentAgreement } from "../../domain/esign/envelope_store.ts";

// The shape the table promises. A row that breaks it is a fault: no agreement is sent on a guess.
const agreementRow = z.object({
  document_path: z.string().min(1),
  document_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  document_title: z.string().trim().min(1),
  // PostgREST can give a numeric column as a number or as its text.
  creator_split_pct: z.union([z.number(), z.string().regex(/^\d{1,3}(\.\d+)?$/).transform(Number.parseFloat)]).pipe(z.number().gt(0).lte(100)),
});

/**
 * Consent database adapter (service-role). The Supabase client is created
 * LAZILY on first use rather than in the constructor: webhook routes must
 * be able to reject unsigned requests (HMAC fail-closed) BEFORE any env /
 * DB dependency is touched — an unconfigured environment must surface as a
 * clean error at the point of real DB work, never as a pre-auth 500.
 */
export class SupabaseAdapter implements ConsentDatabasePort, EsignEnvelopeStore, AgreementFiles {
  private client: SupabaseClient | null = null;

  private async ensureClient(): Promise<SupabaseClient> {
    this.client ??= await getSupabaseAdmin();
    if (!this.client) throw new Error("SUPABASE_URL or SUPABASE_SECRET_KEY is not set: consents and agreements cannot be read or stored");
    return this.client;
  }

  async submitConsent(command: SubmitConsentCommand): Promise<void> {
    const { error } = await (await this.ensureClient()).rpc("submit_consent", {
      p_product_id: command.productId,
      p_kind: command.kind,
      p_decision: command.decision,
      p_text_version: command.textVersion,
      p_document_sha256: command.documentSha256,
      p_typed_name: command.typedName,
      p_ip: command.ip,
      p_user_agent: command.userAgent,
      p_auth_provider: command.authProvider,
      p_external_ref: command.externalRef,
      p_evidence_path: command.evidencePath,
      p_user_id: command.userId
    });

    if (error) {
      // Keep the Postgres SQLSTATE and constraint/message so callers can tell a unique violation
      // (23505 = replayed envelope) from a real failure.
      const errPayload = error as { code?: string; message?: string; details?: string; hint?: string; constraint?: string };
      // Extract constraint name from error message (or fall back to error.constraint)
      const constraintMatch = (errPayload.message ?? "").match(/violates unique constraint "([^"]+)"/);
      const constraint = constraintMatch?.[1] ?? errPayload.constraint;
      throw Object.assign(new Error(`Failed to submit consent: ${error.message}`), {
        code: error.code,
        constraint,
        details: errPayload.details,
      });
    }
  }

  async readAgreement(productId: string): Promise<ProductAgreement | null> {
    const { data, error } = await (await this.ensureClient())
      .from("product_agreements")
      .select("document_path, document_sha256, document_title, creator_split_pct")
      .eq("product_id", productId)
      .limit(1);
    if (error || !data) throw new Error(`Failed to read the agreement of product ${productId}: ${error?.message ?? "neither rows nor an error"}`, { cause: error });
    if (data.length === 0) return null;
    const row = agreementRow.safeParse(data[0]);
    if (!row.success) throw new Error(`The agreement recorded for product ${productId} is not usable: ${z.prettifyError(row.error)}`);
    const { document_path, document_sha256, document_title, creator_split_pct } = row.data;
    return { documentPath: document_path, documentSha256: document_sha256, title: document_title, creatorSplitPct: creator_split_pct };
  }

  async saveEnvelope(record: EsignEnvelopeRecord & SentAgreement): Promise<void> {
    const { error } = await (await this.ensureClient()).from("esign_envelopes").insert({
      provider: record.provider,
      envelope_id: record.envelopeId,
      kind: record.kind,
      product_id: record.productId,
      signer_id: record.signerId,
      text_version: record.textVersion,
      provider_mode: record.providerMode,
      document_sha256: record.documentSha256,
      creator_split_pct: record.creatorSplitPct,
    });
    if (error) throw new Error(`Failed to record e-sign envelope ${record.envelopeId}: ${error.message}`, { cause: error });
  }

  async findEnvelope(provider: string, envelopeId: string): Promise<EsignEnvelopeRecord | null> {
    const { data, error } = await (await this.ensureClient())
      .from("esign_envelopes")
      .select("kind, product_id, signer_id, text_version, provider_mode")
      .eq("provider", provider)
      .eq("envelope_id", envelopeId)
      .limit(1);
    if (error) throw new Error(`Failed to read e-sign envelope ${envelopeId}: ${error.message}`, { cause: error });
    // "Never recorded" is a final refusal, so an answer with neither rows nor an error must not be read as one.
    if (!data) throw new Error(`Failed to read e-sign envelope ${envelopeId}: neither rows nor an error`);
    const row = data[0];
    if (!row) return null;
    return {
      provider,
      envelopeId,
      kind: row.kind,
      productId: row.product_id,
      signerId: row.signer_id,
      textVersion: row.text_version,
      providerMode: row.provider_mode,
    };
  }

  async listUnsigned(
    of: Pick<EsignEnvelopeRecord, "kind" | "productId" | "signerId" | "textVersion"> & SentAgreement,
    since: Date,
    counts: (record: EsignEnvelopeRecord) => boolean,
  ): Promise<EsignEnvelopeRecord[]> {
    const { data, error } = await (await this.ensureClient())
      .from("esign_envelopes")
      .select("provider, envelope_id, provider_mode")
      .eq("product_id", of.productId)
      .eq("signer_id", of.signerId)
      .eq("kind", of.kind)
      .eq("text_version", of.textVersion)
      .eq("document_sha256", of.documentSha256)
      .eq("creator_split_pct", of.creatorSplitPct)
      .gte("created_at", since.toISOString())
      .order("created_at", { ascending: false })
      .order("envelope_id", { ascending: true })
      .limit(ESIGN_CONFIG.reopen_read_limit);
    if (error || !data) throw new Error(`Failed to read earlier e-sign envelopes: ${error?.message ?? "neither rows nor an error"}`, { cause: error });
    const records = data
      .map((row): EsignEnvelopeRecord => ({ kind: of.kind, productId: of.productId, signerId: of.signerId, textVersion: of.textVersion, provider: row.provider, envelopeId: row.envelope_id, providerMode: row.provider_mode }))
      .filter(counts);
    if (records.length === 0) return [];
    const { data: consents, error: consentError } = await (await this.ensureClient())
      .from("consents")
      .select("external_ref")
      .eq("kind", of.kind)
      .in("external_ref", records.map((record) => record.envelopeId));
    if (consentError || !Array.isArray(consents)) throw new Error(`Failed to check existing consents: ${consentError?.message ?? "neither rows nor an error"}`, { cause: consentError });
    const signed = new Set(consents.map((consent) => consent.external_ref));
    return records.filter((record) => !signed.has(record.envelopeId)).slice(0, ESIGN_CONFIG.reopen_check_limit);
  }

  async listEnvelopesWithoutConsent(since: Date, signal: AbortSignal): Promise<EnvelopeRef[]> {
    const found: EnvelopeRef[] = [];
    const size = ESIGN_CONFIG.reconcile_page_size;
    for (let from = 0; ; from += size) {
      const { data: envelopes, error } = await (await this.ensureClient())
        .from("esign_envelopes")
        .select("provider, envelope_id, kind, provider_mode")
        .gte("created_at", since.toISOString())
        .order("created_at", { ascending: true })
        .order("envelope_id", { ascending: true })
        .range(from, from + size - 1)
        .abortSignal(signal);
      if (error || !envelopes) throw new Error(`Failed to list e-sign envelopes: ${error?.message ?? "neither rows nor an error"}`, { cause: error });
      if (envelopes.length === 0) return found;
      const { data: consents, error: consentError } = await (await this.ensureClient())
        .from("consents")
        .select("kind, external_ref")
        .in("external_ref", envelopes.map((e) => e.envelope_id))
        .abortSignal(signal);
      if (consentError || !consents) throw new Error(`Failed to list consents of e-sign envelopes: ${consentError?.message ?? "neither rows nor an error"}`, { cause: consentError });
      const signed = new Set(consents.map((c) => `${c.kind} ${c.external_ref}`));
      for (const e of envelopes) {
        if (!signed.has(`${e.kind} ${e.envelope_id}`)) found.push({ provider: e.provider, envelopeId: e.envelope_id, providerMode: e.provider_mode });
      }
      if (envelopes.length < size) return found;
    }
  }

  async listSignedAgreements(signal: AbortSignal): Promise<SignedAgreement[]> {
    const found: SignedAgreement[] = [];
    const size = ESIGN_CONFIG.reconcile_page_size;
    for (let from = 0; ; from += size) {
      const { data, error } = await (await this.ensureClient())
        .from("consents")
        .select("evidence_path, document_sha256")
        .eq("kind", "C3_revenue_split")
        .eq("decision", "given")
        .not("evidence_path", "is", null)
        .order("signed_at", { ascending: true })
        .order("id", { ascending: true })
        .range(from, from + size - 1)
        .abortSignal(signal);
      if (error || !data) throw new Error(`Failed to list signed agreements: ${error?.message ?? "neither rows nor an error"}`, { cause: error });
      found.push(...data.map((row) => ({ path: row.evidence_path, sha256: row.document_sha256 })));
      if (data.length < size) return found;
    }
  }

  async readAgreementFile(path: string): Promise<Uint8Array> {
    const { data, error } = await (await this.ensureClient()).storage.from("consents").download(path, undefined, { signal: AbortSignal.timeout(ESIGN_CONFIG.storage_fetch_timeout_ms) });
    if (error || !data) throw new Error(`Failed to read the signed agreement ${path}: ${error?.message ?? "neither a file nor an error"}`, { cause: error });
    return new Uint8Array(await data.arrayBuffer());
  }

  async hasConsentFor(kind: string, externalRef: string): Promise<boolean> {
    const { data, error } = await (await this.ensureClient())
      .from("consents")
      .select("id")
      .eq("kind", kind)
      .eq("external_ref", externalRef)
      .order("id", { ascending: true })
      .limit(1);
    if (error || !Array.isArray(data)) throw new Error(`Failed to check existing consent: ${error?.message ?? "neither rows nor an error"}`);
    return data.length > 0;
  }
}
