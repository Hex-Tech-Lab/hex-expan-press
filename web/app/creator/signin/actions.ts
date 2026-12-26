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

// Production origin allow-list: the request host is trusted ONLY when it is on
// this list — anything else (spoofed/proxied Host header) falls back to the
// canonical origin so the OAuth round-trip can never be steered to an
// attacker-controlled domain. The list is this site's own address, with and
// without www, so a sandbox built as production never trusts the live names.
// Extra internal hosts can be added via ALLOWED_AUTH_HOSTS (comma-separated).
function allowedProdHosts(canonical: string): Set<string> {
  const bare = new URL(canonical).host.replace(/^www\./, "");
  return new Set([
    bare,
    `www.${bare}`,
    ...String(process.env.ALLOWED_AUTH_HOSTS ?? "")
      .split(",")
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean),
  ]);
}

/** First value of a comma-separated proxy header, trimmed and lowercased ("" when absent). */
function firstHeaderValue(raw: string | null): string {
  return (raw ?? "").split(",")[0].trim().toLowerCase();
}

async function resolveOrigin(): Promise<string> {
  const h = await headers();
  const host = firstHeaderValue(h.get("x-forwarded-host") ?? h.get("host"));

  if (process.env.VERCEL_ENV === "production") {
    // Production: use the request host only when allow-listed; otherwise pin the
    // canonical origin (the OAuth provider allow-list and every deployed asset
    // expect one domain there). Always https.
    const canonical = siteOrigin();
    return host && allowedProdHosts(canonical).has(host) ? `https://${host}` : canonical;
  }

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
export async function signInWithGoogleAction(): Promise<void> {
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

/** Marketing opt-in preference (legacy signin persisted it client-side). */
export async function setMarketingOptInAction(formData: FormData): Promise<void> {
  const optin = formData.get("optin") === "on";
  // Preference storage is a server cookie; the Supabase client is not needed
  // for this action (profile-table storage lands with the portal work).
  // Await BEFORE the redirect — a Server Action redirect aborts remaining
  // execution, so a fire-and-forget write silently loses the preference
  // (Wave 5.1 race-condition fix).
  const { storeMarketingOptIn } = await import("../../../src/lib/marketing-optin");
  await storeMarketingOptIn(optin);
  redirect("/creator/signin?optin=1");
}
