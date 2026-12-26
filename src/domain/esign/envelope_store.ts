/** Whether the envelope was made with a live or a test key. A test signature has no legal force. */
export type EsignProviderMode = "live" | "test";

/**
 * My own record of an envelope, written before it is sent. The provider's completion message does not say which book, person or
 * wording an envelope belongs to, so the webhook takes these facts from here and never from the message (table esign_envelopes).
 */
export interface EsignEnvelopeRecord {
  provider: string;
  envelopeId: string;
  kind: "C3_revenue_split";
  productId: string;
  signerId: string;
  textVersion: string;
  providerMode: EsignProviderMode;
}

export type EnvelopeRef = Pick<EsignEnvelopeRecord, "provider" | "envelopeId">;

export interface EsignEnvelopeStore {
  /** Throws unless the record is stored. */
  saveEnvelope(record: EsignEnvelopeRecord): Promise<void>;
  /** The stored record, or null when this envelope was never recorded. Throws when the read fails. */
  findEnvelope(provider: string, envelopeId: string): Promise<EsignEnvelopeRecord | null>;
  /** This person's newest few envelopes for this book and wording made since `since` that `counts` accepts and that have no consent yet, newest first. Throws when a read fails. */
  listUnsigned(
    of: Pick<EsignEnvelopeRecord, "kind" | "productId" | "signerId" | "textVersion">,
    since: Date,
    counts: (record: EsignEnvelopeRecord) => boolean,
  ): Promise<EsignEnvelopeRecord[]>;
  /** Every envelope made since `since` that has no consent yet, oldest first. Throws when a read fails or `signal` ends it. */
  listEnvelopesWithoutConsent(since: Date, signal: AbortSignal): Promise<EnvelopeRef[]>;
}
