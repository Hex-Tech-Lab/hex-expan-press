"use server";

import { headers } from "next/headers";
import { redirect, unstable_rethrow } from "next/navigation";
import { createSsrClient } from "../../../src/lib/supabase-ssr";
import { reportAuthFault } from "../../../src/lib/auth-faults";
import { emailSchema } from "../../../src/lib/zod-rules";
import { siteOrigin } from "../../../../src/config/site";
import { AUTH_REDIRECT_HOSTS } from "../../../../payments/src/settings_registry";

/**
 * Sign-in Server Actions (Wave 5): authentication lives entirely server-side.
 * Tokens never reach client JS — the @supabase/ssr client writes the session
 * as HttpOnly cookies (Secure in production, SameSite=Lax) on the
 * /auth/callback code exchange.
 */

/** A host as it is compared: trimmed, lowercased and without the final dot it may have. */
const hostName = (raw: string): string => raw.trim().toLowerCase().replace(/\.$/, "");

/**
 * In production the request host is trusted only when it is this site's own host, with or without www, or named in ALLOWED_AUTH_HOSTS
 * (comma-separated). Any other host, for example a spoofed Host header, gives the site's own address, so the sign-in round trip can never
 * be steered to another domain. Both forms are needed: the verifier cookie belongs to the host the creator is on. A listed host signs in
 * also when the setting is missing.
 */
function productionOrigin(host: string): string {
  const listed = String(process.env.ALLOWED_AUTH_HOSTS ?? "").split(",").map(hostName);
  if (host && listed.includes(host)) return `https://${host}`;
  const own = siteOrigin();
  const bare = new URL(own).host.replace(/^www\./, "");
  return [bare, `www.${bare}`].includes(host) ? `https://${host}` : own;
}

/** The host in the first value of a comma-separated proxy header ("" when absent). */
function firstHeaderValue(raw: string | null): string {
  return hostName((raw ?? "").split(",")[0]);
}

async function resolveOrigin(): Promise<string> {
  const h = await headers();
  const host = firstHeaderValue(h.get("x-forwarded-host") ?? h.get("host"));

  if (process.env.VERCEL_ENV === "production") return productionOrigin(host);

  // Previews/local: bind the OAuth round-trip to the EXACT host the user is
  // on (request-scoped, not env-scoped). The PKCE verifier cookie is
  // host-scoped — a redirectTo on any other domain alias (pinned env origin,
  // bare VERCEL_URL vs the open deployment alias) makes Google return to a
  // host where that cookie does not exist, and the exchange fails as
  // "Sign-in link expired or already used" (P0 2026-09-29, founder report).
  // The host is taken only when it is this project's own preview deployment or
  // localhost (AUTH_REDIRECT_HOSTS in the settings registry); a spoofed or
  // comma-chained header never becomes the redirect origin.
  const isLocal = AUTH_REDIRECT_HOSTS.local_host_pattern.test(host);
  if (isLocal || AUTH_REDIRECT_HOSTS.preview_host_pattern.test(host)) {
    // Vercel previews are always https. Local dev is http unless the proxy says https.
    const proto = firstHeaderValue(h.get("x-forwarded-proto"));
    const scheme = isLocal && proto !== "https" ? "http" : "https";
    return `${scheme}://${host}`;
  }
  if (process.env.VERCEL_URL) return `https://${process.env.VERCEL_URL}`;
  return "http://localhost:3000";
}

/** Google OAuth via PKCE — the ssr client persists the verifier in a cookie. */
export async function signInWithGoogleAction(formData: FormData): Promise<void> {
  await keepOptIn(formData);
  try {
    const origin = await resolveOrigin();
    const supabase = await createSsrClient();
    const { data, error } = await supabase.auth.signInWithOAuth({
      provider: "google",
      options: { redirectTo: `${origin}/auth/callback` },
    });
    if (error) {
      reportAuthFault("google_start", error);
      redirect("/creator/signin?error=oauth");
    }
    if (!data.url) {
      reportAuthFault("google_start", { name: "MissingOAuthUrl" });
      redirect("/creator/signin?error=oauth");
    }
    redirect(data.url);
  } catch (err) {
    // Env gaps must surface as the OAuth error param, never an action crash
    // (same defect class as the 2026-09-29 middleware/callback P0 fix).
    unstable_rethrow(err); // re-throw Next navigation signals (redirect/notFound) untouched
    reportAuthFault("google_start", err);
    redirect("/creator/signin?error=oauth");
  }
}

/**
 * Email OTP magic link. The Supabase project (verified live 2026-09-28:
 * /auth/v1/settings — email:true, mailer_autoconfirm:false) sends a magic
 * link that lands on /auth/callback; if the project forced the implicit
 * (hash-token) flow instead of PKCE, the AuthBridge fallback on the
 * dashboard remains until the config is migrated.
 */
export async function signInWithOtpAction(formData: FormData): Promise<void> {
  // O5: validate before any Supabase call; a malformed or over-long address never reaches the OTP send.
  const parsed = emailSchema.safeParse(String(formData.get("email") ?? "").trim());
  if (!parsed.success) redirect("/creator/signin?error=invalid_email");
  const email = parsed.data;
  await keepOptIn(formData);

  try {
    const origin = await resolveOrigin();
    const supabase = await createSsrClient();
    const { data, error } = await supabase.auth.signInWithOtp({
      email,
      options: { emailRedirectTo: `${origin}/auth/callback` },
    });
    if (error) {
      if (error.code === "email_address_invalid") redirect("/creator/signin?error=invalid_email");
      // Everything else is reported, 429 (Too Many Requests) as a warning: a visitor who asks twice and an exhausted email quota
      // arrive with the same code, and the quota stops every creator from signing in.
      reportAuthFault("email_send", error);
      if (error.code === "over_email_send_rate_limit" || error.status === 429) {
        redirect("/creator/signin?error=rate_limited");
      }
      redirect("/creator/signin?error=otp");
    }
    // Auto-confirm projects return the session INLINE (no email leg) — the ssr
    // client has already written the HttpOnly cookies, so land the creator
    // straight on the dashboard. Email-confirm projects (our production state)
    // fall through to the "check your inbox" notice.
    if (data.session) redirect("/creator/dashboard");
    redirect("/creator/signin?sent=1");
  } catch (err) {
    unstable_rethrow(err); // re-throw Next navigation signals (redirect/notFound) untouched
    reportAuthFault("email_send", err);
    redirect("/creator/signin?error=otp");
  }
}

/**
 * Keeps the updates tick, sent along by both sign-in forms, in its cookie. Awaited before the sign-in, because the redirect at its end
 * stops everything after it. A failure is reported and never stops a creator from signing in. A form without the field changes nothing.
 */
async function keepOptIn(formData: FormData): Promise<void> {
  const optin = formData.get("optin");
  if (optin !== "on" && optin !== "off") return;
  try {
    const { storeMarketingOptIn } = await import("../../../src/lib/marketing-optin");
    await storeMarketingOptIn(optin === "on");
  } catch (err) {
    reportAuthFault("optin_store", err);
  }
}
