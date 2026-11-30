/**
 * Buyer-facing copy for erasure requests and the retention purge. ONE module: every response the erasure routes send
 * reads from here, so a counsel edit lands in one place.
 *
 * DRAFT: counsel review required. Do not publish or send this wording until counsel has approved it.
 */
export const ERASURE_COPY_STATUS = "draft: counsel review required" as const;

export const ERASURE_COPY = {
  requestAccepted:
    "If an order is linked to this email address, we will send a link to confirm the request. We do not confirm whether an account exists.",
  requestsClosed: "Erasure requests are not open yet. Please try again later.",
  rateLimited: "Too many requests from this connection. Please try again later.",
  erased: "Your buyer contact details have been erased. Records we must keep are described in the notes below.",
  partlyRetained:
    "Some records are kept because a refund or a payment adjustment is on record. Each is kept until the date shown, then removed.",
  linkInvalid: "This erasure link is not valid.",
  linkExpired: "This erasure link has expired. Please submit a new request.",
} as const;

const HOLD_REASON_COPY: Record<"refund_or_adjustment_on_record", string> = {
  refund_or_adjustment_on_record: "a refund or a payment adjustment is on record",
};

/** The notice for one held sale: the reason it is kept and the date it is removed, shown in the display zone. */
export function retainedNotice(reason: keyof typeof HOLD_REASON_COPY, untilIso: string, timeZone: string): string {
  const when = new Intl.DateTimeFormat("en-GB", { timeZone, dateStyle: "long", timeStyle: "short" }).format(new Date(untilIso));
  return `Kept because ${HOLD_REASON_COPY[reason]}. Removed on or after ${when}.`;
}
