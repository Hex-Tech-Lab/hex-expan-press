/**
 * Create-attempt record for the e-sign legal write (B2B, at-most-once).
 *
 * Firma has no idempotency key on create or create-and-send, and no external-reference field on the request. So every
 * create is recorded here BEFORE the provider is called, and its outcome is recorded AFTER. The attempt id is also the
 * marker placed in the signing-request name: when an outcome is unknown, Firma's list endpoint (GET /signing-requests,
 * name filter) finds out whether the request exists, and no second create is issued.
 */
export type EsignAttemptStatus = "pending" | "created" | "not_created" | "unresolved" | "reset";

/** Statuses that block a new create for the same product (single active attempt, H2). A reset attempt no longer blocks.
 *  'pending' blocks too: a row left pending by a crash may already have an envelope at Firma, so only the manual reset clears it. */
export const ACTIVE_ATTEMPT_STATUSES: readonly EsignAttemptStatus[] = ["pending", "created", "unresolved"];

export interface EsignCreateAttemptStore {
  /** Records a new attempt as 'pending'. Must succeed before the provider is called. Throws on failure. */
  begin(attempt: { attemptId: string; creatorId: string; productId: string; createdAt: string }): Promise<void>;
  /** The attempt for this product in an active status (created or unresolved), or null. Throws on a read failure (fail closed). */
  findActiveAttempt(productId: string): Promise<{ attemptId: string; status: EsignAttemptStatus } | null>;
  /**
   * Manual reset by an operator (admin only, see resetEsignAttempt). Only an active attempt can be reset; the reset is recorded with
   * who and when. Throws when no active attempt matches the id.
   */
  resetActiveAttempt(attemptId: string, reset: { resetBy: string; resetAt: string }): Promise<void>;
  /** Stores the id of the request the provider created for this attempt. Throws on failure. */
  markCreated(attemptId: string, providerRequestId: string): Promise<void>;
  /** The provider definitely did not create the request. Throws on failure. */
  markNotCreated(attemptId: string, reason: string): Promise<void>;
  /** The outcome could not be determined. No new create may be issued for this attempt. Throws on failure. */
  markUnresolved(attemptId: string, reason: string): Promise<void>;
}

/**
 * A create was refused because an attempt for the same product is still active (created or unresolved). There is no automatic
 * override: an operator resets the attempt by id (resetEsignAttempt). Named ESIGN_ACTIVE_ATTEMPT so logs and callers can match it.
 */
export class EsignActiveAttemptError extends Error {
  readonly code = "ESIGN_ACTIVE_ATTEMPT" as const;
  readonly retryable = false;

  constructor(
    message: string,
    readonly productId: string,
    readonly activeAttemptId: string,
    readonly activeStatus: EsignAttemptStatus,
  ) {
    super(message);
    this.name = "EsignActiveAttemptError";
  }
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
