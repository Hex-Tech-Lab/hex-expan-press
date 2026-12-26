/**
 * This site's own address (NEXT_PUBLIC_SITE_ORIGIN), for links that must come back to the site they started on. There is no default: a
 * sandbox without the setting would otherwise send its visitors to the live site. A site built as production is https only.
 */
export function siteOrigin(): string {
  const value = (process.env.NEXT_PUBLIC_SITE_ORIGIN ?? "").trim();
  const web = process.env.VERCEL_ENV === "production" ? /^https:\/\//i : /^https?:\/\//i;
  if (web.test(value) && URL.canParse(value)) return new URL(value).origin;
  const error = new Error("NEXT_PUBLIC_SITE_ORIGIN is not set, or is not a web address (https in production): this site does not know its own address");
  error.name = "SiteOriginMissing"; // sign-in reports carry the name only
  throw error;
}
