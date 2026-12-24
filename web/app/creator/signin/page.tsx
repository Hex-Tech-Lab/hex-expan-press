import { GLOBAL } from "../../../../payments/src/settings_registry";
import { readMarketingOptIn } from "../../../src/lib/marketing-optin";
import SignInClient from "./signin-client";
import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Sign in · ExpanPress",
};

export interface SignInPageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

function firstValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/** Creator sign-in (Wave 5): App Router page replacing the legacy static HTML. */
export default async function SignInPage({ searchParams }: SignInPageProps) {
  const params = await searchParams;
  const optinCookie = await readMarketingOptIn();
  const supportEmail = GLOBAL.email.support;

  if (firstValue(params.sent) === "1") {
    return <SignInClient mode="sent" optinDefault={optinCookie ?? false} supportEmail={supportEmail} />;
  }
  if (firstValue(params.error) === "invalid_email") {
    return <SignInClient mode="error" message="Please enter a valid email address." optinDefault={optinCookie ?? false} supportEmail={supportEmail} />;
  }
  if (firstValue(params.error) === "otp") {
    return <SignInClient mode="error" message="Could not send the email. Please try again." optinDefault={optinCookie ?? false} supportEmail={supportEmail} />;
  }
  if (firstValue(params.error) === "rate_limited") {
    return (
      <SignInClient
        mode="error"
        message="Too many sign-in emails were requested. Please wait a minute and try again."
        optinDefault={optinCookie ?? false}
        supportEmail={supportEmail}
      />
    );
  }
  if (firstValue(params.error) === "oauth") {
    return (
      <SignInClient
        mode="error"
        message="Google sign-in could not start. Please try again, or use the email link below."
        optinDefault={optinCookie ?? false}
        supportEmail={supportEmail}
      />
    );
  }
  if (firstValue(params.error) === "auth") {
    return (
      <SignInClient
        mode="error"
        message="Sign-in link expired or was already used. Please request a new one."
        optinDefault={optinCookie ?? false}
        supportEmail={supportEmail}
      />
    );
  }
  if (firstValue(params.error) === "auth_unavailable") {
    return (
      <SignInClient
        mode="error"
        message="Sign-in could not be completed because of a problem on this site. Please wait a few minutes, then request a new link."
        optinDefault={optinCookie ?? false}
        supportEmail={supportEmail}
      />
    );
  }
  return <SignInClient mode="form" optinDefault={optinCookie ?? false} supportEmail={supportEmail} />;
}
