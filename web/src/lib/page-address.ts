import * as Sentry from "@sentry/nextjs";
import { siteOrigin } from "../../../src/config/site";
import { takeReportSlot } from "./download-faults";

/**
 * A page's own address for search engines and shared links (canonical and og:url). A deployment that does not know its address, such as a
 * preview, leaves it out: naming the live site there would be a wrong claim. In production that is a fault: it stops the build,
 * where no report could be sent yet, and later it is reported, at most once a minute because the pages are public.
 */
export function pageAddress(path: string): string | undefined {
  try {
    return new URL(path, siteOrigin()).toString();
  } catch (caught) {
    const err = caught instanceof Error ? caught : new Error(String(caught), { cause: caught });
    if (process.env.VERCEL_ENV === "production") {
      if (process.env.NEXT_PHASE === "phase-production-build") throw err;
      const slot = takeReportSlot("page_address");
      if (slot.report) {
        console.error("[page-address] this site does not know its own address:", err);
        Sentry.captureException(err, { tags: { surface: "page_address" }, extra: { held_back_since_last_report: slot.suppressed } });
      }
    }
    return undefined;
  }
}
