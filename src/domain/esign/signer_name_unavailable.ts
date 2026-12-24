/** The creator's legal name could not be read from the signed C1 consent, so no agreement may be sent. */
export class SignerNameUnavailableError extends Error {
  override name = "SignerNameUnavailableError";
}
