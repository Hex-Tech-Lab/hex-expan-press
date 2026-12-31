import * as Sentry from "@sentry/nextjs";
import { takeReportSlot } from "./download-faults";

/** Where in the sign-in or session cycle the auth service failed. */
export type AuthStep =
  | "google_start"
  | "provider_callback"
  | "code_exchange"
  | "link_verify"
  | "email_send"
  | "session_client"
  | "session_read"
  | "session_verify"
  | "sign_out"
  | "optin_store"
  | "proxy_client"
  | "proxy_session_read"
  | "proxy_refresh";

/**
 * A 4xx is the auth server's answer about what the visitor sent (an expired link, a revoked or forged session), except 401 (my key
 * is refused) and 429 (the project is rate limited), which are mine to fix. Network errors have status 0.
 */
export const isVisitorRejection = (status: number | undefined): boolean =>
  status !== undefined && status >= 400 && status < 500 && status !== 401 && status !== 429;

const SAFE_WORD = /^\w{1,64}$/;

function describe(err: unknown): { text: string; status: number | undefined } {
  const { name, code, status } = (typeof err === "object" && err !== null ? err : {}) as { name?: unknown; code?: unknown; status?: unknown };
  const httpStatus = typeof status === "number" ? status : undefined;
  const words = [name, code].filter((word): word is string => typeof word === "string" && SAFE_WORD.test(word));
  return { text: [...(words.length ? words : ["UnknownError"]), ...(httpStatus === undefined ? [] : [`status ${httpStatus}`])].join(", "), status: httpStatus };
}

/**
 * Logs an auth fault and sends it to Sentry. Only the error's name, code and status are used: an auth message can quote the
 * visitor's email address. Throttled per step, because the pages are public, the proxy runs on every
 * page request, and an outage hits all of them.
 */
export function reportAuthFault(step: AuthStep, err: unknown): void {
  const { text, status } = describe(err);
  const message = `auth ${step} failed: ${text}`;
  console.error(message);
  const level = status === 429 ? "warning" : "error";
  const slot = takeReportSlot(`auth:${step}:${level}`);
  if (!slot.report) return;
  Sentry.captureException(new Error(message), {
    level,
    tags: { surface: "auth", step },
    extra: slot.suppressed ? { suppressed_since_last_report: slot.suppressed } : {},
  });
}

/** Reports the error unless it is the auth server's normal answer about a link or session. Returns whether it was a fault. */
export function reportUnlessVisitorRejection(step: AuthStep, err: { status?: number }): boolean {
  if (isVisitorRejection(err.status)) return false;
  reportAuthFault(step, err);
  return true;
}
