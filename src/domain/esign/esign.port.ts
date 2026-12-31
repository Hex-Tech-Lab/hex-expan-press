import type { EsignProviderMode } from "./envelope_store.ts";

export interface Signer {
  name: string;
  email: string;
}

export interface CreateEnvelopeCommand {
  /**
   * Provider-agnostic reference to the agreement PDF to sign.
   * Adapters resolve this to their own storage/document fetch.
   */
  agreementPath: string;
  /** The PDF must have this SHA-256 (hex). Adapters check it before they create anything. */
  agreementSha256: string;
  signers: Signer[];
  /** Name of the request, as the signer and the provider's dashboard show it. */
  title: string;
  redirectUrl: string;
  /**
   * Stores my own record of the envelope. Adapters call it after the provider made the envelope and before anything is sent to the
   * signer. When it throws, nothing is sent.
   */
  recordBeforeSend(envelope: DraftEnvelope): Promise<void>;
}

export interface DraftEnvelope {
  provider: string;
  envelopeId: string;
  providerMode: EsignProviderMode;
}

export interface CreateEnvelopeResult {
  envelopeId: string;
  signUrl: string;
}

export interface EsignProviderPort {
  /**
   * Creates an envelope, records it (recordBeforeSend) and sends it to the signer.
   * Returns the signing URL and the provider's envelope ID.
   */
  createEnvelope(command: CreateEnvelopeCommand): Promise<CreateEnvelopeResult>;
}

export interface WebhookEvent {
  eventType: 'envelope.completed' | 'unknown';
  envelopeId: string;
}

export interface WebhookValidationResult {
  providerName?: string;
  isValid: boolean;
  event?: WebhookEvent;
  error?: string;
  /** HTTP classification hint for the failure: 401 = the sender could not be
   *  authenticated (bad/missing signature), 400 = post-authentication payload
   *  rejection. Routes use this to distinguish unauthenticated traffic from a
   *  verified sender whose event failed validation. */
  httpStatus?: number;
}

export interface EsignWebhookPort {
  parseAndValidateWebhook(body: string, headers: Record<string, string | string[] | undefined>): WebhookValidationResult;
}

/**
 * Evidence operations for a completed envelope (sprint-10 audit F1).
 * The consent row must never reference an evidence PDF that was not fetched,
 * uploaded and read-back verified first — adapters own both sides because the
 * provider knows how to retrieve the signed artifact and the existing
 * fetchAgreementPdf precedent already reaches Supabase Storage from here.
 */
export interface EsignEvidencePort {
  /**
   * Retrieves the signed (completed) document bytes for an envelope.
   * Implementations must throw on any failure — a missing artifact must
   * never be papered over with empty bytes.
   */
  fetchCompletedDocument(envelopeId: string): Promise<Uint8Array>;
  /**
   * Stores the evidence at `objectPath`, reads it back and returns the stored
   * bytes. A stored file is never replaced: when one is already there, its
   * bytes are returned, and the fingerprint must be taken from them.
   */
  uploadConsentEvidence(objectPath: string, bytes: Uint8Array): Promise<Uint8Array>;
  /**
   * What the provider's own record says: "finished" (everybody signed), "closed" (declined, cancelled or expired), or "open". Throws when
   * the provider cannot be asked.
   */
  envelopeState(envelopeId: string): Promise<EnvelopeState>;
  /** Whether reopen can find this envelope: it was made with a key of the mode in use now. Asks nobody. */
  canReopen(draft: Pick<DraftEnvelope, "providerMode">): boolean;
  /**
   * Whether an envelope made earlier still stands for this signer: "open" with the signing address when it was sent and waits for exactly
   * this name and email, "finished" when it is signed, or "none" (never sent, ended, unknown to the provider, made with a key of the
   * other mode, or for another name or email). Throws when the provider's state cannot be read. When only the signing address cannot be
   * read, that is reported and the answer is "unreadable".
   */
  reopen(draft: DraftEnvelope, signer: Signer): Promise<ReopenedEnvelope>;
}

export type ReopenedEnvelope = { state: "open"; signUrl: string } | { state: "finished" | "none" | "unreadable" };

export type EnvelopeState = "finished" | "closed" | "open";
