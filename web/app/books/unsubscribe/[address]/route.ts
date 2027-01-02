import { NextRequest, NextResponse } from "next/server";
import { reportPaymentFault } from "../../../../../payments/src/fault_reporter";
import { errorFacts } from "../../../../../payments/src/error_names";
import { EMAIL_HASH_RE, recordUnsubscribe } from "../../../../../payments/src/unsubscribe";
import { GLOBAL } from "../../../../../payments/src/settings_registry";
import { renderBrandedB2cHtml, type BrandedB2cHtmlOptions } from "../../../../src/lib/branded-html";
import { takeReportSlot } from "../../../../src/lib/download-faults";

export const runtime = "nodejs";

type Params = { params: Promise<{ address: string }> };

function page(status: number, options: Omit<BrandedB2cHtmlOptions, "title" | "kicker">): NextResponse {
  return new NextResponse(renderBrandedB2cHtml({ title: options.heading, kicker: "Email updates", ...options }), {
    status,
    headers: { "content-type": "text/html; charset=utf-8", "referrer-policy": "no-referrer", "cache-control": "no-store", "x-robots-tag": "noindex, nofollow" },
  });
}

const notALink = (): NextResponse =>
  page(404, {
    heading: "This link is not complete",
    body: `Please open the whole link from the email. Or write to ${GLOBAL.email.support}, and we will take your address off the list.`,
  });

/** Asks first and changes nothing: mail programs and virus scanners open every link of an email by themselves. */
export async function GET(_request: NextRequest, { params }: Params): Promise<NextResponse> {
  if (!EMAIL_HASH_RE.test((await params).address)) return notALink();
  return page(200, {
    heading: "Unsubscribe from our emails?",
    body: "Press the button, and we will send you no more updates, news or offers. Emails that belong to a purchase, such as your download link, still reach you.",
    submitLabel: "Unsubscribe",
  });
}

/** The button of the page above, and the unsubscribe button of a mail program (RFC 8058), which posts without opening the page. */
export async function POST(_request: NextRequest, { params }: Params): Promise<NextResponse> {
  const { address } = await params;
  if (!EMAIL_HASH_RE.test(address)) return notALink();
  try {
    await recordUnsubscribe(address);
  } catch (err) {
    const slot = takeReportSlot("unsubscribe");
    if (slot.report) {
      reportPaymentFault(err instanceof Error ? err : new Error(errorFacts(err)), { area: "unsubscribe", level: "error", extra: { suppressed_since_last_report: slot.suppressed } });
    }
    return page(503, {
      heading: "That did not work",
      body: `You are not unsubscribed yet. Please try again in a few minutes. Or write to ${GLOBAL.email.support}, and we will do it for you.`,
      submitLabel: "Try again",
    });
  }
  // The same answer for every address, so the page tells nobody who our buyers are.
  return page(200, { heading: "You are unsubscribed", body: "We will send you no more updates, news or offers. You can close this page." });
}
