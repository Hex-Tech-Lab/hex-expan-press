/** No agreement may be sent, because the signer's account has no email address the provider can mail it to. Trying again cannot help. */
export class SignerEmailUnavailableError extends Error {
  override name = "SignerEmailUnavailableError";
}
