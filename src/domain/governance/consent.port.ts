export interface SubmitConsentCommand {
  productId: string;
  userId: string;
  kind: string; // e.g., 'C3_revenue_split'
  decision: 'given' | 'declined';
  textVersion: string;
  documentSha256: string;
  typedName: string;
  /** Null when it is not known. */
  ip: string | null;
  userAgent: string | null;
  authProvider: string;
  externalRef?: string;
  evidencePath?: string;
}

export interface ConsentDatabasePort {
  /**
   * Persists a consent record into the append-only evidence table.
   */
  submitConsent(command: SubmitConsentCommand): Promise<void>;
  /**
   * Replay pre-check (P2, external review PR #78): true when a consent row
   * already exists for (kind, externalRef) — the webhook short-circuits the
   * evidence round-trip and acknowledges. Lookup errors MUST throw; the use
   * case decides to fall through to the evidence+insert flow.
   */
  hasConsentFor(kind: string, externalRef: string): Promise<boolean>;
}
