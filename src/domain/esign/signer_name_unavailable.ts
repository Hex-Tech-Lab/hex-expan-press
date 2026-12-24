/**
 * No agreement may be sent, because the signed C1 consent gave no legal name. "unreadable": the reads failed, and a later try can work.
 * "missing": C1 holds no first and last name, so trying again cannot help.
 */
export class SignerNameUnavailableError extends Error {
  override name = "SignerNameUnavailableError";
  readonly reason: "unreadable" | "missing";
  constructor(reason: "unreadable" | "missing", message: string, options?: ErrorOptions) {
    super(message, options);
    this.reason = reason;
  }
}
