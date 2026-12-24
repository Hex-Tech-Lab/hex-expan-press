// A refused link is the visitor's own outcome; a failed auth service is a fault: reported, and not called an expired link.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { AuthApiError, AuthRetryableFetchError } from "@supabase/supabase-js";

const mocks = vi.hoisted(() => ({ captureException: vi.fn(), createSsrClient: vi.fn(), answer: vi.fn() }));
vi.mock("@sentry/nextjs", () => ({ captureException: mocks.captureException }));
vi.mock("../../../../src/lib/supabase-ssr", () => ({ createSsrClient: mocks.createSsrClient }));

import { GET } from "../route";
import { resetDownloadReportThrottle } from "../../../../src/lib/download-faults";

vi.spyOn(console, "error").mockImplementation(() => {});
const visit = async (query: string) => (await GET(new NextRequest(`http://localhost:3000/auth/callback?${query}`))).headers.get("location");
const reports = () => mocks.captureException.mock.calls.map(([error]) => (error as Error).message);
const SIGNIN = "http://localhost:3000/creator/signin?error=";

beforeEach(() => {
  vi.clearAllMocks();
  resetDownloadReportThrottle();
  mocks.createSsrClient.mockImplementation(async () => ({ auth: { exchangeCodeForSession: mocks.answer, verifyOtp: mocks.answer } }));
});

describe.each([
  ["code_exchange", "code=abc"],
  ["link_verify", "token_hash=x&type=magiclink"],
])("%s", (step, query) => {
  it("a refused link is not reported", async () => {
    mocks.answer.mockResolvedValue({ error: new AuthApiError("expired", 403, "otp_expired") });
    expect(await visit(query)).toBe(`${SIGNIN}auth`);
    expect(reports()).toEqual([]);
  });

  it("an outage is reported and named as one", async () => {
    mocks.answer.mockResolvedValue({ error: new AuthRetryableFetchError("down", 503) });
    expect(await visit(query)).toBe(`${SIGNIN}auth_unavailable`);
    expect(reports()).toEqual([`auth ${step} failed: AuthRetryableFetchError, status 503`]);
  });

  it("missing setup is reported and named as an outage", async () => {
    mocks.createSsrClient.mockRejectedValue(new Error("supabaseUrl is required."));
    expect(await visit(query)).toBe(`${SIGNIN}auth_unavailable`);
    expect(reports()).toEqual([`auth ${step} failed: Error`]);
  });
});

describe("an error sent back by the provider", () => {
  it("server_error is reported with its code, never with its description", async () => {
    expect(await visit("error=server_error&error_code=unexpected_failure&error_description=creator%40example.com")).toBe(`${SIGNIN}auth_unavailable`);
    expect(reports()).toEqual(["auth provider_callback failed: ProviderCallbackError, unexpected_failure"]);
  });

  it.each(["server_error", "temporarily_unavailable", "unauthorized_client", "invalid_scope", "unsupported_response_type"])(
    "%s without a code is reported by its own name",
    async (word) => {
      expect(await visit(`error=${word}`)).toBe(`${SIGNIN}auth_unavailable`);
      expect(reports()).toEqual([`auth provider_callback failed: ProviderCallbackError, ${word}`]);
    },
  );

  it.each(["error=access_denied&error_code=otp_expired", "error=invalid_request", ""])("'%s' is the visitor's own outcome", async (query) => {
    expect(await visit(query)).toBe(`${SIGNIN}auth`);
    expect(reports()).toEqual([]);
  });
});
