import * as Sentry from "@sentry/nextjs";
import { siteOrigin } from "../../../src/config/site";

/**
 * A page's own address for search engines and shared links (canonical and og:url). A deployment that does not know its address, such as a
 * preview, leaves it out: naming the live site there would be a wrong claim. In production that is a fault, so it is reported.
 */
export function pageAddress(path: string): string | undefined {
  try {
    return new URL(path, siteOrigin()).toString();
  } catch (err) {
    if (process.env.VERCEL_ENV === "production") {
      console.error("[page-address] this site does not know its own address:", err);
      Sentry.captureException(err, { tags: { surface: "page_address" } });
    }
    return undefined;
  }
}
