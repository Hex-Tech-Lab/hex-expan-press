/**
 * No agreement may be sent, because the signed C1 consent gave no legal name. "unreadable": the reads failed, and a later try can work.
 * "missing": the signer has no C1 with a full legal name, so trying again cannot help.
 */
export class SignerNameUnavailableError extends Error {
  override name = "SignerNameUnavailableError";
  readonly reason: "unreadable" | "missing";
  constructor(reason: "unreadable" | "missing", message: string, options?: ErrorOptions) {
    super(message, options);
    this.reason = reason;
  }
}
