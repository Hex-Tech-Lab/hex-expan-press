/** The id an adapter gives an envelope when a completed message carries none. No real id has brackets or a space (table esign_envelopes). */
export const ADAPTER_MISSING_ENVELOPE_ID = "(no id)";

/** One finished envelope whose signed PDF and consent still have to be stored. */
export interface EsignEvidenceJob {
  provider: string;
  envelopeId: string;
  /** Address and user agent of the provider's completion message. Null when no message arrived (the daily check found the envelope). */
  ip: string | null;
  userAgent: string | null;
}

export interface EsignEvidenceQueue {
  /**
   * Resolves only when the queue has accepted the job, and throws otherwise. `trigger` names what asked for the job: a second job for the
   * same envelope and trigger may be dropped, one with any other trigger is kept.
   */
  enqueue(job: EsignEvidenceJob, trigger: string): Promise<void>;
}
