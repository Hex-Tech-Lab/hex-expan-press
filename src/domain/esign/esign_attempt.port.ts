/**
 * Create-attempt record for the e-sign legal write (B2B, at-most-once).
 *
 * Firma has no idempotency key on create or create-and-send, and no external-reference field on the request. So every
 * create is recorded here BEFORE the provider is called, and its outcome is recorded AFTER. The attempt id is also the
 * marker placed in the signing-request name: when an outcome is unknown, Firma's list endpoint (GET /signing-requests,
 * name filter) finds out whether the request exists, and no second create is issued.
 */
export type EsignAttemptStatus = "pending" | "created" | "not_created" | "unresolved";

export interface EsignCreateAttemptStore {
  /** Records a new attempt as 'pending'. Must succeed before the provider is called. Throws on failure. */
  begin(attempt: { attemptId: string; creatorId: string; createdAt: string }): Promise<void>;
  /** Stores the id of the request the provider created for this attempt. Throws on failure. */
  markCreated(attemptId: string, providerRequestId: string): Promise<void>;
  /** The provider definitely did not create the request. Throws on failure. */
  markNotCreated(attemptId: string, reason: string): Promise<void>;
  /** The outcome could not be determined. No new create may be issued for this attempt. Throws on failure. */
  markUnresolved(attemptId: string, reason: string): Promise<void>;
}

/** The provider definitely did not create the request, so a retry of the create is safe (through the normal capped retry path). */
export class EsignCreateRetryableError extends Error {
  readonly retryable = true;
  readonly outcome = "not_created" as const;
  /** The HTTP status when Firma rejected the create (for example 402 Payment Required for insufficient credits). Absent on a transport failure. */
  readonly status?: number;

  constructor(
    message: string,
    readonly attemptId: string,
    options?: { cause?: unknown; status?: number },
  ) {
    super(message, { cause: options?.cause });
    this.name = "EsignCreateRetryableError";
    this.status = options?.status;
  }
}

/** The provider may have created the request and it could not be confirmed. The create must not be retried; it needs reconciliation. */
export class EsignCreateOutcomeUnknownError extends Error {
  readonly retryable = false;
  readonly outcome = "unresolved" as const;

  constructor(
    message: string,
    readonly attemptId: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "EsignCreateOutcomeUnknownError";
  }
}
