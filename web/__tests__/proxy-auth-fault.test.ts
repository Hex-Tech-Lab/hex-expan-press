import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GLOBAL } from "../../payments/src/settings_registry";
import { makeTestJwt } from "../src/lib/__tests__/jwt-fixtures";
import { resetDownloadReportThrottle } from "../src/lib/download-faults";

// PR 185 review: which auth outcomes the proxy reports. The real @supabase/ssr client runs; only its fetch is replaced.
const captureException = vi.hoisted(() => vi.fn());
vi.mock("@sentry/nextjs", () => ({ captureException }));

const { proxy } = await import("../proxy");

const reply = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status });
const unavailable = reply(503, { message: "unavailable" });

/** A session cookie anyone can write. The proxy cannot verify its token locally, so it asks the auth server. */
const forgedCookie = (expiresInSeconds: number, user: unknown = {}) => {
  const exp = Math.floor(Date.now() / 1000) + expiresInSeconds;
  const session = { access_token: makeTestJwt({ sub: "x", exp }, { secret: "not-the-project-secret" }), refresh_token: "made-up", expires_at: exp, user };
  return `base64-${Buffer.from(JSON.stringify(session)).toString("base64url")}`;
};

const visit = (cookie: string) =>
  proxy(new NextRequest("https://expanpress.com/creator/dashboard", { headers: { cookie: `sb-portal-auth=${cookie}` } }));

describe("proxy auth fault reports", () => {
  beforeEach(() => {
    captureException.mockReset();
    resetDownloadReportThrottle();
    vi.stubEnv("SUPABASE_URL", "https://auth.test");
    vi.stubEnv("SUPABASE_PUBLISHABLE_KEY", "test-key");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each([
    ["a session shape that makes the auth client throw", () => forgedCookie(3600, "not an object"), unavailable],
    ["a token the auth server rejects", () => forgedCookie(3600), reply(403, { code: "bad_jwt", message: "invalid JWT" })],
    ["a refresh token the auth server rejects", () => forgedCookie(-3600), reply(400, { code: "refresh_token_not_found", message: "Invalid Refresh Token" })],
  ])("does not report %s, and a later outage still is", async (_name, cookie, answer) => {
    vi.stubGlobal("fetch", vi.fn(answer));
    expect((await visit(cookie())).status).toBe(200);
    expect(captureException).not.toHaveBeenCalled();

    vi.stubGlobal("fetch", vi.fn(unavailable));
    expect((await visit(forgedCookie(3600))).status).toBe(200);
    expect(captureException).toHaveBeenCalledTimes(1);
    expect(captureException.mock.calls[0]).toEqual([
      expect.objectContaining({ message: "auth proxy_refresh failed: AuthRetryableFetchError, status 503" }),
      { level: "error", tags: { surface: "auth", step: "proxy_refresh" }, extra: {} },
    ]);
  });

  it("reports an outage once per window, then again with the count it skipped", async () => {
    vi.stubGlobal("fetch", vi.fn(unavailable));
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
    for (let i = 0; i < 4; i++) await visit(forgedCookie(3600));
    expect(captureException).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(60_000);
    await visit(forgedCookie(3600));
    expect(captureException).toHaveBeenCalledTimes(2);
    expect(captureException.mock.calls[1][1]).toMatchObject({ extra: { suppressed_since_last_report: 3 } });
  });

  it("reports an auth server that does not answer within the deadline", async () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => undefined)));
    vi.useFakeTimers();
    const pending = visit(forgedCookie(3600));
    await vi.advanceTimersByTimeAsync(GLOBAL.payments.buyer_db_read_timeout_ms + 1);
    expect((await pending).status).toBe(200);
    expect(captureException.mock.calls.map(([error]) => (error as Error).message)).toEqual([
      `auth proxy_refresh failed: AuthTimeout, limit_${GLOBAL.payments.buyer_db_read_timeout_ms}_ms`,
    ]);
  });

  it.each([
    ["our key is refused", 401],
    ["we are rate limited", 429],
  ])("reports it when %s", async (_name, status) => {
    vi.stubGlobal("fetch", vi.fn(reply(status, { message: "no" })));
    expect((await visit(forgedCookie(3600))).status).toBe(200);
    expect(captureException).toHaveBeenCalledTimes(1);
  });

  it("reports missing auth settings", async () => {
    vi.stubEnv("SUPABASE_URL", "");
    expect((await visit(forgedCookie(3600))).status).toBe(200);
    expect(captureException).toHaveBeenCalledTimes(1);
  });
});
