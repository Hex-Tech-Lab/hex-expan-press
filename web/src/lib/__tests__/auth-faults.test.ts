import { beforeEach, describe, expect, it, vi } from "vitest";

const captureException = vi.hoisted(() => vi.fn());
vi.mock("@sentry/nextjs", () => ({ captureException }));

import { AuthApiError, AuthPKCECodeVerifierMissingError, AuthRetryableFetchError, AuthUnknownError } from "@supabase/supabase-js";
import { isVisitorRejection, reportAuthFault, reportUnlessVisitorRejection } from "../auth-faults";
import { resetDownloadReportThrottle } from "../download-faults";

const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

beforeEach(() => {
  captureException.mockReset();
  consoleError.mockClear();
  resetDownloadReportThrottle();
});

describe("isVisitorRejection", () => {
  it("is true for every 4xx except 401 and 429, and for nothing else", () => {
    const rejected = [undefined, 0, ...Array.from({ length: 500 }, (_, i) => i + 100)].filter((status) => isVisitorRejection(status));
    expect(rejected).toEqual(Array.from({ length: 100 }, (_, i) => i + 400).filter((status) => status !== 401 && status !== 429));
  });
});

describe("reportUnlessVisitorRejection, with the real auth-js errors", () => {
  it.each([
    ["an expired link", new AuthApiError("Token has expired", 403, "otp_expired")],
    ["a used code", new AuthApiError("flow state not found", 404, "flow_state_not_found")],
    ["a link opened in another browser", new AuthPKCECodeVerifierMissingError()],
  ])("%s is a normal event", (_, error) => {
    expect(reportUnlessVisitorRejection("link_verify", error)).toBe(false);
    expect(captureException).not.toHaveBeenCalled();
  });

  it.each([
    ["no network", new AuthRetryableFetchError("fetch failed", 0), "error", "AuthRetryableFetchError, status 0"],
    ["a server fault", new AuthRetryableFetchError("Bad Gateway", 502), "error", "AuthRetryableFetchError, status 502"],
    ["my key refused", new AuthApiError("Invalid API key", 401, undefined), "error", "AuthApiError, status 401"],
    ["the rate limit", new AuthApiError("limit", 429, "over_email_send_rate_limit"), "warning", "AuthApiError, over_email_send_rate_limit, status 429"],
    ["an unreadable answer", new AuthUnknownError("bad json", null), "error", "AuthUnknownError"],
  ])("%s is reported once", (_, error, level, text) => {
    expect(reportUnlessVisitorRejection("link_verify", error)).toBe(true);
    expect(captureException).toHaveBeenCalledOnce();
    expect(captureException).toHaveBeenCalledWith(expect.objectContaining({ message: `auth link_verify failed: ${text}` }), {
      level,
      tags: { surface: "auth", step: "link_verify" },
      extra: {},
    });
  });
});

describe("reportAuthFault", () => {
  it("never repeats the message, or a name or code that is not one plain word", () => {
    const email = "creator@example.com";
    reportAuthFault("email_send", new AuthApiError(`Email address ${email} is invalid`, 500, `code ${email}`));
    reportAuthFault("sign_out", Object.assign(new Error(email), { name: `Error ${email}` }));
    reportAuthFault("code_exchange", email);
    reportAuthFault("google_start", null);
    const sent = captureException.mock.calls.map(([error]) => (error as Error).message);
    expect(sent).toEqual([
      "auth email_send failed: AuthApiError, status 500",
      "auth sign_out failed: UnknownError",
      "auth code_exchange failed: UnknownError",
      "auth google_start failed: UnknownError",
    ]);
    expect(JSON.stringify([captureException.mock.calls, consoleError.mock.calls])).not.toContain(email);
    expect(captureException.mock.calls.every(([error]) => (error as Error).cause === undefined)).toBe(true);
  });

  it("logs every fault, sends one per step and level in a window, and counts the rest in the next one", () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(1_000);
    const outage = new AuthRetryableFetchError("down", 503);
    for (let i = 0; i < 3; i++) reportAuthFault("session_verify", outage);
    reportAuthFault("session_verify", new AuthApiError("limit", 429, "over_request_rate_limit"));
    reportAuthFault("session_read", outage);
    expect(consoleError).toHaveBeenCalledTimes(5);
    expect(captureException).toHaveBeenCalledTimes(3);
    now.mockReturnValue(1_000 + 60_000);
    reportAuthFault("session_verify", outage);
    expect(captureException).toHaveBeenLastCalledWith(expect.any(Error), expect.objectContaining({ extra: { suppressed_since_last_report: 2 } }));
    now.mockRestore();
  });
});
