"use client";

import { useState } from "react";
import { useFormStatus } from "react-dom";
import { BrandButton, BrandField, BrandFooter, BrandFrame, BrandWordmark } from "../../../src/components/brand/brand";
import { useHydrated } from "../../../src/lib/use-hydrated";
import { AppleIcon, GoogleIcon } from "./icons";
import { signInWithGoogleAction, signInWithOtpAction } from "./actions";

export type SignInMode = "form" | "sent" | "error";

function GoogleSubmitButton() {
  const { pending } = useFormStatus();
  return (
    <BrandButton type="submit" disabled={pending} className="mb-3 min-h-11 w-full justify-center text-base">
      <GoogleIcon />
      {pending ? "Connecting to Google…" : "Continue with Google"}
    </BrandButton>
  );
}

function OtpSubmitButton() {
  const { pending } = useFormStatus();
  return (
    <BrandButton type="submit" disabled={pending} className="min-h-11 shrink-0 self-auto text-base">
      {pending ? "Sending…" : "Send link"}
    </BrandButton>
  );
}

/**
 * Client surface for the creator sign-in page (Wave 5, unified with BrandFrame/BrandButton/BrandField).
 * All auth submits go through Server Actions — no token ever touches client JS.
 */
export default function SignInClient({
  mode,
  message,
  optinDefault,
  supportEmail,
}: {
  mode: SignInMode;
  message?: string;
  optinDefault: boolean;
  supportEmail?: string;
}) {
  // One tick for both ways to sign in: each form sends it along, so it never needs a button of its own.
  const [optin, setOptin] = useState(optinDefault);
  const hydrated = useHydrated();
  const optinField = <input type="hidden" name="optin" value={optin ? "on" : "off"} />;

  return (
    <BrandFrame outerClassName="justify-between">
      <header className="flex items-center justify-between">
        <BrandWordmark href="/" label="ExpanPress home" />
      </header>

      <main className="mx-auto w-full max-w-[580px] flex flex-col gap-6">
        <div>
          <p className="mb-2 text-[11px] sm:text-xs font-mono font-medium uppercase tracking-[0.16em] text-gray-600">
            Account
          </p>
          <h1 className="text-3xl sm:text-4xl font-bold leading-[1.15] tracking-tight text-gray-900">
            Sign in
          </h1>
          <p className="mt-2 text-base text-gray-700">Access your books and account details.</p>
        </div>

        {mode === "sent" ? (
          <div className="glass-card card-shadow rounded-[32px] border-[1.5px] border-[#fff2e4] p-6 sm:p-8">
            <p className="text-base font-semibold text-[#296E50]" role="status">
              Check your inbox — we sent you a sign-in link. It expires shortly, so use it soon.
            </p>
          </div>
        ) : (
          <div className="glass-card card-shadow rounded-[32px] border-[1.5px] border-[#fff2e4] p-6 sm:p-8">
            <form action={signInWithGoogleAction}>
              {optinField}
              <GoogleSubmitButton />
            </form>

            <BrandButton
              variant="secondary"
              type="button"
              disabled
              aria-disabled="true"
              aria-label="Continue with Apple — coming soon"
              className="min-h-11 w-full justify-center py-3 text-base"
            >
              <AppleIcon />
              Continue with Apple
            </BrandButton>
            <p className="mt-2 text-xs text-gray-600">
              Sign in with Apple is coming soon — use Google or an email link for now.
            </p>

            <div
              className="my-5 flex items-center gap-3 text-xs text-gray-600 before:flex-1 before:border-t before:border-[#dcc7b4] after:flex-1 after:border-t after:border-[#dcc7b4]"
              aria-hidden
            >
              or
            </div>

            <form action={signInWithOtpAction} className="contents">
              {optinField}
              <label htmlFor="email" className="mb-2 block text-sm font-semibold text-gray-900">
                Email me a sign-in link
              </label>
              <div className="flex flex-wrap gap-2.5">
                <BrandField
                  type="email"
                  id="email"
                  name="email"
                  autoComplete="email"
                  inputMode="email"
                  placeholder="you@example.com"
                  required
                  className="min-h-11 min-w-0 flex-[1_1_240px]"
                />
                <OtpSubmitButton />
              </div>
            </form>

            {mode === "error" && message ? (
              <p className="mt-3.5 text-sm font-semibold text-[#b3401e]" role="alert">
                {message}
              </p>
            ) : null}

            <div className="mt-5 flex items-start gap-3">
              <input
                type="checkbox"
                id="optin"
                checked={optin}
                // A change made before the scripts run would not be sent, so the box waits for them.
                disabled={!hydrated}
                onChange={(event) => setOptin(event.target.checked)}
                className="mt-0.5 h-6 w-6 flex-[0_0_auto] accent-[#E8622C]"
              />
              <label htmlFor="optin" className="text-sm font-normal text-gray-700">
                Send me updates (saved in a cookie on this device when you sign in; no marketing emails are sent yet)
              </label>
            </div>
          </div>
        )}
      </main>

      <BrandFooter>
        <a href="/privacy.html" className="hover:text-gray-700 transition-colors">
          Privacy Policy
        </a>
        <a href="/terms.html" className="hover:text-gray-700 transition-colors">
          Terms of Service
        </a>
        {supportEmail ? <span>{supportEmail}</span> : null}
      </BrandFooter>
    </BrandFrame>
  );
}
