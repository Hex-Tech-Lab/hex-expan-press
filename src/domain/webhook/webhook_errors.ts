/**
 * Typed webhook error taxonomy (sprint-10 audit F5).
 *
 * Error PROSE was load-bearing: routes classified 400-vs-500 with
 * `message.includes("validation failed")`, so any rewording silently inverted
 * the provider retry contract. Classification now runs on this class;
 * messages are for humans only.
 */

import type { SettledRefund } from "../payments/payments.port.ts";
export class WebhookValidationError extends Error {
  /**
   * Whether the SENDER was cryptographically verified before this error was
   * raised. undefined = not tracked (legacy paths); false = raised BEFORE any
   * signature verification succeeded (e.g. no provider claimed the signature
   * headers) — routes must NOT durably record (quarantine) such rejects, or
   * unauthenticated traffic could force service-role audit_log writes.
   */
  senderVerified?: boolean;

  /**
   * True when the refusal's Sentry event was already sent where it was decided (an adapter or the snapshot check). The route still
   * records and answers it, but does not report it again, so one refusal is one Sentry event (cubic P2, PR 170).
   */
  alreadyReported?: boolean;

  /** A verified, settled refund behind this refusal: the route ends the buyer's download link before it answers. */
  refund?: SettledRefund;

  constructor(
    message: string,
    readonly httpStatus = 400
  ) {
    super(message);
    this.name = "WebhookValidationError";
  }
}

/**
 * A sale refused because its booking switch is off (S3 for live, S2 with I1 for sandbox). The engine reports the refusal once, at the
 * seam where the switch is read. `alreadyReported` tells the route not to report it again, so one refusal is one Sentry event.
 */
export class BookingSwitchOffError extends Error {
  readonly alreadyReported = true;

  constructor(message: string) {
    super(message);
    this.name = "BOOKING_SWITCH_OFF";
  }
}
