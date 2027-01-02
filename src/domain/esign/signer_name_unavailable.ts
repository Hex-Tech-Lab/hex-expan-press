export type SignerNameReason = "unreadable" | "missing" | "other_person";

/**
 * No agreement may be sent, because the signed C1 consent gave no legal name. "unreadable": the reads failed, and a later try can work.
 * "missing": the C1 that stands is not there or not given with a full legal name, so trying again cannot help. "other_person": somebody
 * else of the same creator gave the C1 that stands, and that person signs the agreement.
 */
export class SignerNameUnavailableError extends Error {
  override name = "SignerNameUnavailableError";
  readonly reason: SignerNameReason;
  constructor(reason: SignerNameReason, message: string, options?: ErrorOptions) {
    super(message, options);
    this.reason = reason;
  }
}
