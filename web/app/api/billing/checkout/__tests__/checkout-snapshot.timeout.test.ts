import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GLOBAL } from "../../../../../../payments/src/settings_registry";

// Audit H4: the buyer waits on checkout_snapshot, so the call has the registry deadline. This file uses the real Supabase client
// over a stalled fetch, so it proves that the deadline aborts the request and how the client hands the abort back to the route.
const sentry = vi.hoisted(() => ({ captureException: vi.fn() }));
vi.mock("@sentry/nextjs", () => ({ captureException: sentry.captureException }));

const { GET, POST } = await import("../route");

const PID = "57596c19-c550-4bde-b17a-e87b86d005c5";
const URL_ = `http://localhost:3000/api/billing/checkout?product=${PID}`;
const fetchMock = vi.fn();
let deadline: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  sentry.captureException.mockReset();
  vi.stubEnv("SUPABASE_URL", "https://unitchk.supabase.co");
  vi.stubEnv("SUPABASE_PUBLISHABLE_KEY", "publishable-test");
  // The database never answers: the request ends only when its signal aborts, as a real fetch does.
  fetchMock.mockReset().mockImplementation(
    (_url: unknown, init: RequestInit) =>
      new Promise((_resolve, reject) => {
        const signal = init.signal;
        if (!signal) return reject(new Error("checkout_snapshot was called without a deadline"));
        signal.addEventListener("abort", () => reject(signal.reason));
      }),
  );
  vi.stubGlobal("fetch", fetchMock);
  // Same signal, shorter wait: the registry value is asserted below, not waited for.
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  deadline = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => realTimeout(5));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function expectOneTimeoutReport() {
  expect(deadline.mock.calls).toEqual([[GLOBAL.payments.buyer_db_read_timeout_ms]]);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(String(fetchMock.mock.calls[0][0])).toBe("https://unitchk.supabase.co/rest/v1/rpc/checkout_snapshot");
  expect(sentry.captureException).toHaveBeenCalledTimes(1);
  const [error, context] = sentry.captureException.mock.calls[0] as [Error, unknown];
  expect(error.message).toContain("TimeoutError");
  expect(context).toEqual({ tags: { surface: "checkout_route", reason: "snapshot_read_failed" } });
}

describe("checkout snapshot deadline", () => {
  it("answers a stalled database with 503 lookup_unavailable and Retry-After, reported once", async () => {
    const res = await GET(new NextRequest(URL_));
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe(String(GLOBAL.payments.checkout_db_retry_after_seconds));
    expect(res.headers.get("location")).toBeNull();
    expect(await res.json()).toMatchObject({ ok: false, code: "lookup_unavailable" });
    expectOneTimeoutReport();
  });

  it("gives a browser form post the branded page with the same status, Retry-After and reference code", async () => {
    const body = new URLSearchParams({ product: PID, buyer_email: "buyer@example.com", buyer_email_confirm: "buyer@example.com" });
    const res = await POST(new NextRequest(URL_, { method: "POST", body, headers: { accept: "text/html" } }));
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe(String(GLOBAL.payments.checkout_db_retry_after_seconds));
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(await res.text()).toContain("lookup_unavailable");
    expectOneTimeoutReport();
  });
});
