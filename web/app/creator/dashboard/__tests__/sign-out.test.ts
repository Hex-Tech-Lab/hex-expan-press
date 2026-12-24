// Sign-out always clears the cookies; only a real revocation fault is reported.
import { beforeEach, expect, it, vi } from "vitest";
import { AuthApiError, AuthRetryableFetchError } from "@supabase/supabase-js";

const mocks = vi.hoisted(() => ({ captureException: vi.fn(), createSsrClient: vi.fn(), signOut: vi.fn(), clearPortalCookies: vi.fn() }));
vi.mock("@sentry/nextjs", () => ({ captureException: mocks.captureException }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(url);
  },
  unstable_rethrow: vi.fn(),
}));
vi.mock("../../../../src/lib/supabase-ssr", () => ({ createSsrClient: mocks.createSsrClient }));
vi.mock("../../../../src/lib/supabase-server", () => ({ clearPortalCookies: mocks.clearPortalCookies, getVerifiedPortalSession: vi.fn() }));

import { signOutAction } from "../actions";
import { resetDownloadReportThrottle } from "../../../../src/lib/download-faults";

vi.spyOn(console, "error").mockImplementation(() => {});

beforeEach(() => {
  vi.clearAllMocks();
  resetDownloadReportThrottle();
  mocks.createSsrClient.mockImplementation(async () => ({ auth: { signOut: mocks.signOut } }));
});

it.each([
  ["a clean sign-out", () => mocks.signOut.mockResolvedValue({ error: null }), []],
  ["a session that was already gone", () => mocks.signOut.mockResolvedValue({ error: new AuthApiError("gone", 400, "refresh_token_not_found") }), []],
  ["a failed revocation", () => mocks.signOut.mockResolvedValue({ error: new AuthRetryableFetchError("down", 503) }), ["auth sign_out failed: AuthRetryableFetchError, status 503"]],
  ["missing setup", () => mocks.createSsrClient.mockRejectedValue(new Error("supabaseUrl is required.")), ["auth sign_out failed: Error"]],
])("%s", async (_, arrange, expected) => {
  arrange();
  await expect(signOutAction()).rejects.toThrow("/creator/signin");
  expect(mocks.clearPortalCookies).toHaveBeenCalledOnce();
  expect(mocks.captureException.mock.calls.map(([error]) => (error as Error).message)).toEqual(expected);
});
