/** Which payment address a rail may have. One rule for the checkout route, the storefront and the launch script. Pure: no imports. */

/** Null when the address can be used. `sandboxAllowed`: whether this deployment may send a buyer to a provider's test site at all. */
export function railUrlProblem(raw: unknown, expectedMode: string | null | undefined, sandboxAllowed: boolean): string | null {
  if (typeof raw !== "string" || raw.trim() === "") return "missing";
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch (err) {
    console.warn("[billing/checkout] malformed rail checkout_url:", err instanceof Error ? err.message : String(err));
    return "malformed";
  }
  if (url.protocol !== "https:") return "not https";
  const labels = url.hostname.toLowerCase().split(/[.-]/);
  const pathSegments = url.pathname.toLowerCase().split("/").filter(Boolean);
  const isSandboxUrl =
    labels.includes("sandbox") ||
    labels.includes("test") ||
    labels.includes("stage") ||
    pathSegments[0] === "test";
  if (isSandboxUrl && !sandboxAllowed) return "sandbox host not allowed";
  if (expectedMode === "live" && isSandboxUrl) return "sandbox rail on live product";
  if (expectedMode === "sandbox" && !isSandboxUrl) return "live rail on sandbox product";
  return null;
}
