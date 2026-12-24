import type { RefundedAmount, RefundNotice } from "../../../../../payments/src/link_revocation";
import { currencyMinorUnits } from "../../../../../payments/src/sale_snapshot";
import type { BillingEvent, RefundIssuedEvent } from "../../../../../src/domain/payments/payments.port";

/** The refunds in a verified delivery that end a download link on a switched-off rail: settled ones whose amount the adapter
 *  could check. An unsettled refund, or one the adapter marks amountUnverifiable, is left for manual review, as on the main path. */
export function settledRefundNotices(events: readonly BillingEvent[]): Array<Omit<RefundNotice, "providerName">> {
  const notices: Array<Omit<RefundNotice, "providerName">> = [];
  for (const event of events) {
    if (event.eventType !== "refund_issued") continue;
    const refund = event as RefundIssuedEvent;
    if (refund.settled === false || refund.amountUnverifiable === true) continue;
    const refunded = refundedAmount(refund);
    notices.push({ saleId: refund.saleId, ...(refund.refundId ? { refundId: refund.refundId } : {}), ...(refunded !== undefined ? { refunded } : {}) });
  }
  return notices;
}

/** The refunded amount in major units. With no amount, the adapter has already refused a partial refund (payments.port.ts,
 *  RefundIssuedEvent), so the refund is a full reversal. An amount in a currency with no known minor unit, or one that does not fit
 *  thousandths, is judged unverified. */
function refundedAmount(refund: RefundIssuedEvent): RefundedAmount | undefined {
  if (refund.totalCents === undefined) return "full";
  const currency = refund.currency?.toUpperCase();
  const minor = currency ? currencyMinorUnits(currency) : undefined;
  if (currency === undefined || minor === undefined) return undefined;
  // Revocation compares amounts in thousandths. A currency with more minor digits (CLF, UYW) whose amount does not fit thousandths
  // exactly would be rounded there, so it is passed with no amount and judged unverified (cubic P1, PR 216).
  if (minor > 3 && refund.totalCents % 10 ** (minor - 3) !== 0) return undefined;
  return { amount: refund.totalCents / 10 ** minor, currency };
}
