/**
 * This site's own address (NEXT_PUBLIC_SITE_ORIGIN), for links that must come back to the site they started on. There is no default: a
 * sandbox without the setting would otherwise send its visitors to the live site.
 */
export function siteOrigin(): string {
  const value = (process.env.NEXT_PUBLIC_SITE_ORIGIN ?? "").trim();
  if (/^https?:\/\//i.test(value) && URL.canParse(value)) return new URL(value).origin;
  const error = new Error("NEXT_PUBLIC_SITE_ORIGIN is not set, or is not a web address: this site does not know its own address");
  error.name = "SiteOriginMissing"; // sign-in reports carry the name only
  throw error;
}
