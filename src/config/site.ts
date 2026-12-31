/** The live site. Only for telling it apart from every other one; links use siteOrigin(). */
export const LIVE_SITE_HOST = "expanpress.com";

/**
 * This site's own address (NEXT_PUBLIC_SITE_ORIGIN), for links that must come back to the site they started on. There is no default: a
 * sandbox without the setting would otherwise send its visitors to the live site. A production deployment must use https.
 */
export function siteOrigin(): string {
  const value = (process.env.NEXT_PUBLIC_SITE_ORIGIN ?? "").trim();
  const allowed = process.env.VERCEL_ENV === "production" ? /^https:\/\//i : /^https?:\/\//i;
  if (allowed.test(value) && URL.canParse(value)) return new URL(value).origin;
  const error = new Error("NEXT_PUBLIC_SITE_ORIGIN is not set, or is not a web address (https in production): this site does not know its own address");
  error.name = "SiteOriginMissing"; // sign-in reports carry the name only
  throw error;
}
