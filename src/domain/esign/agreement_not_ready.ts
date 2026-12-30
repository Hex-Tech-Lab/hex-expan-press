/** No agreement was recorded for this book (table product_agreements), so nothing can be sent. The operator records it. */
export class AgreementNotReadyError extends Error {
  override name = "AgreementNotReadyError";
}
