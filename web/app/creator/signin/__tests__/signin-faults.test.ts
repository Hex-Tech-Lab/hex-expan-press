// Every way a sign-in can fail to start: what the creator is told, and whether it reaches Sentry.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AuthApiError, AuthRetryableFetchError } from "@supabase/supabase-js";

const mocks = vi.hoisted(() => ({ captureException: vi.fn(), createSsrClient: vi.fn(), signInWithOtp: vi.fn(), signInWithOAuth: vi.fn(), storeOptIn: vi.fn() }));
vi.mock("@sentry/nextjs", () => ({ captureException: mocks.captureException }));
vi.mock("next/headers", () => ({ headers: async () => new Map([["host", "localhost:3000"]]) }));
vi.mock("next/navigation", () => {
  class Redirect extends Error {}
  return {
    redirect: (url: string) => {
      throw new Redirect(url);
    },
    unstable_rethrow: (err: unknown) => {
      if (err instanceof Redirect) throw err;
    },
  };
});
vi.mock("../../../../src/lib/marketing-optin", () => ({ storeMarketingOptIn: mocks.storeOptIn }));
vi.mock("../../../../src/lib/supabase-ssr", () => ({ createSsrClient: mocks.createSsrClient }));

import { signInWithGoogleAction, signInWithOtpAction } from "../actions";
import { resetDownloadReportThrottle } from "../../../../src/lib/download-faults";

const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
const EMAIL = "creator@example.com";
const target = (run: Promise<void>): Promise<string> => run.then(() => "no redirect", (err: Error) => err.message);
const reports = () => mocks.captureException.mock.calls.map(([error, context]) => [(error as Error).message, context.level]);

function sendLink(): Promise<string> {
  const form = new FormData();
  form.set("email", EMAIL);
  return target(signInWithOtpAction(form));
}

describe("a live-mode site without its own address", () => {
  it.each([
    ["email link", sendLink, "otp", "email_send"],
    ["Google", () => target(signInWithGoogleAction(new FormData())), "oauth", "google_start"],
  ])("%s: reported, never sent to another site", async (_, run, param, step) => {
    vi.stubEnv("VERCEL_ENV", "production");
    vi.stubEnv("NEXT_PUBLIC_SITE_ORIGIN", "");
    expect(await run()).toBe(`/creator/signin?error=${param}`);
    expect(reports()).toEqual([[`auth ${step} failed: SiteOriginMissing`, "error"]]);
    expect(mocks.signInWithOtp).not.toHaveBeenCalled();
    expect(mocks.signInWithOAuth).not.toHaveBeenCalled();
  });
});

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  resetDownloadReportThrottle();
  mocks.createSsrClient.mockImplementation(async () => ({ auth: { signInWithOtp: mocks.signInWithOtp, signInWithOAuth: mocks.signInWithOAuth } }));
});

describe("email link", () => {
  it.each([
    ["the address is refused", new AuthApiError(`Email address ${EMAIL} is invalid`, 400, "email_address_invalid"), "invalid_email", []],
    ["too many emails", new AuthApiError("limit", 429, "over_email_send_rate_limit"), "rate_limited", [["auth email_send failed: AuthApiError, over_email_send_rate_limit, status 429", "warning"]]],
    ["email sign-in is switched off", new AuthApiError("disabled", 422, "otp_disabled"), "otp", [["auth email_send failed: AuthApiError, otp_disabled, status 422", "error"]]],
    ["an outage", new AuthRetryableFetchError("down", 503), "otp", [["auth email_send failed: AuthRetryableFetchError, status 503", "error"]]],
  ])("%s", async (_, error, param, expected) => {
    mocks.signInWithOtp.mockResolvedValue({ data: { session: null }, error });
    expect(await sendLink()).toBe(`/creator/signin?error=${param}`);
    expect(reports()).toEqual(expected);
    expect(JSON.stringify([mocks.captureException.mock.calls, consoleError.mock.calls])).not.toContain(EMAIL);
  });

  it("missing setup is reported and shown as a failed send", async () => {
    mocks.createSsrClient.mockRejectedValue(new Error("supabaseUrl is required."));
    expect(await sendLink()).toBe("/creator/signin?error=otp");
    expect(reports()).toEqual([["auth email_send failed: Error", "error"]]);
  });

  it("a sent link reports nothing", async () => {
    mocks.signInWithOtp.mockResolvedValue({ data: { session: null }, error: null });
    expect(await sendLink()).toBe("/creator/signin?sent=1");
    expect(reports()).toEqual([]);
  });
});

describe("Google", () => {
  it.each([
    ["an error", { data: { url: null }, error: new AuthRetryableFetchError("down", 0) }, "AuthRetryableFetchError, status 0"],
    ["no address to go to", { data: { url: null }, error: null }, "MissingOAuthUrl"],
  ])("%s is reported", async (_, answer, text) => {
    mocks.signInWithOAuth.mockResolvedValue(answer);
    expect(await target(signInWithGoogleAction(new FormData()))).toBe("/creator/signin?error=oauth");
    expect(reports()).toEqual([[`auth google_start failed: ${text}`, "error"]]);
  });

  it("missing setup is reported", async () => {
    mocks.createSsrClient.mockRejectedValue(new Error("supabaseUrl is required."));
    expect(await target(signInWithGoogleAction(new FormData()))).toBe("/creator/signin?error=oauth");
    expect(reports()).toEqual([["auth google_start failed: Error", "error"]]);
  });

  it("a started sign-in goes to Google and reports nothing", async () => {
    mocks.signInWithOAuth.mockResolvedValue({ data: { url: "https://accounts.example/start" }, error: null });
    expect(await target(signInWithGoogleAction(new FormData()))).toBe("https://accounts.example/start");
    expect(reports()).toEqual([]);
  });
});

describe("the updates tick goes along with the sign-in", () => {
  const ways: Array<[string, (form: FormData) => Promise<void>, string]> = [
    ["Google", signInWithGoogleAction, "https://accounts.example/start"],
    ["email link", signInWithOtpAction, "/creator/signin?sent=1"],
  ];
  const cases = ways.flatMap(([way, run, next]) => (["on", "off", undefined] as const).map((value) => ({ way, run, next, value })));

  const formWith = (value: string | undefined): FormData => {
    const form = new FormData();
    form.set("email", EMAIL);
    if (value !== undefined) form.set("optin", value);
    return form;
  };

  beforeEach(() => {
    mocks.signInWithOAuth.mockResolvedValue({ data: { url: "https://accounts.example/start" }, error: null });
    mocks.signInWithOtp.mockResolvedValue({ data: { session: null }, error: null });
    mocks.storeOptIn.mockReset().mockResolvedValue(undefined);
  });

  it.each(cases)("$way, tick $value", async ({ run, next, value }) => {
    expect(await target(run(formWith(value)))).toBe(next);
    expect(mocks.storeOptIn.mock.calls).toEqual(value === undefined ? [] : [[value === "on"]]);
  });

  it.each(ways)("%s: a cookie that cannot be written is reported and does not stop the sign-in", async (_, run, next) => {
    mocks.storeOptIn.mockRejectedValue(new Error("no cookies here"));
    expect(await target(run(formWith("on")))).toBe(next);
    expect(reports()).toEqual([["auth optin_store failed: Error", "error"]]);
  });
});
