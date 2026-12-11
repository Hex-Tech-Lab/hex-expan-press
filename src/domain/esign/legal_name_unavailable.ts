/**
 * The creator's legal name could not be read from the verified records (the C1 typed name, or the auth user metadata).
 *
 * Retryable: the lookup is a read, so a later attempt can succeed. The e-sign flow never substitutes the creator's email
 * for the legal name, so when the lookup fails the envelope is not created and this error is raised instead. The dashboard
 * action maps it to the creator-facing "preparing your agreement" copy (ADR 0072, D3).
 *
 * Lives in the domain folder, not the use case, so the web action can import it without pulling in the use case.
 */
export class EsignLegalNameUnavailableError extends Error {
  readonly retryable = true;

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "EsignLegalNameUnavailableError";
  }
}
