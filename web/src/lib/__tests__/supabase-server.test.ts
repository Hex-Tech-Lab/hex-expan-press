// Authorization regression tests for web/src/lib/supabase-server.ts
// (qa-intel high-severity rule: auth-bearing changes need sibling tests).
//
// Wave 5 contract: the ssr HttpOnly cookie session is the ONLY auth path —
// the legacy `sb_session` JWT bridge is retired.
// Branches covered:
//   1. No ssr-format cookie → null (fail-closed), no network call.
//   2. A non-ssr cookie (e.g. the retired `sb_session`) → still null.
//   3. ssr cookie present but malformed → null (fail-closed).
//   4. Valid ssr session → user validated via getUser against the auth
//      server, queries run under the user's Authorization header (RLS).
//   5. Session token rejected by getUser → null (fail-closed).
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { decodeAndVerifyJwt } from "../jwt-verify";
import { resetDownloadReportThrottle } from "../download-faults";
import { ASYMMETRIC_ALG_FIXTURES, MOCK_HMAC_KEY, makeTestJwt } from "./jwt-fixtures";

const getUserMock = vi.fn();
const getSessionMock = vi.fn();
const createClientMock = vi.fn(() => ({ auth: { getUser: getUserMock } }));
const createServerClientMock = vi.fn(() => ({ auth: { getSession: getSessionMock } }));
const captureException = vi.hoisted(() => vi.fn());
vi.mock("@sentry/nextjs", () => ({ captureException }));

vi.mock("@supabase/supabase-js", () => ({
  createClient: ((...args: unknown[]) => createClientMock(...(args as []))) as never,
}));

vi.mock("@supabase/ssr", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@supabase/ssr")>()),
  createServerClient: ((...args: unknown[]) => createServerClientMock(...(args as []))) as never,
}));

const TEST_SUB_UUID = "57596c19-c550-4bde-b17a-e87b86d005c5";

const cookieStore = new Map<string, { name: string; value: string }>();
function setCookie(name: string, value: string): void {
  cookieStore.set(name, { name, value });
}

vi.mock("next/headers", () => ({
  cookies: () =>
    Promise.resolve({
      get: (name: string) => cookieStore.get(name),
      getAll: () => Array.from(cookieStore.values()),
      set: vi.fn(),
      delete: (name: string) => cookieStore.delete(name),
    }),
}));

beforeEach(() => {
  vi.stubEnv("SUPABASE_URL", "https://example.supabase.co");
  vi.stubEnv("SUPABASE_PUBLISHABLE_KEY", "test-publishable-key");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("getPortalSession (Wave 5 ssr-only authorization branches)", () => {
  beforeEach(() => {
    cookieStore.clear();
    getUserMock.mockReset();
    getSessionMock.mockReset();
    createClientMock.mockClear();
    createServerClientMock.mockClear();
    vi.stubEnv("SUPABASE_JWT_SECRET", MOCK_HMAC_KEY);
    vi.stubEnv("NODE_ENV", "test");
  });

  it("returns null when no ssr cookie exists (fail-closed, no network)", async () => {
    const { getPortalSession } = await import("../supabase-server");
    const result = await getPortalSession();
    expect(result).toBeNull();
    expect(createServerClientMock).not.toHaveBeenCalled();
    expect(getUserMock).not.toHaveBeenCalled();
  });

  it("ignores the retired sb_session JWT cookie — ssr-only, no bridge", async () => {
    setCookie("sb_session", "legacy-bridge-jwt");
    const { getPortalSession } = await import("../supabase-server");
    const result = await getPortalSession();
    expect(result).toBeNull();
    expect(createServerClientMock).not.toHaveBeenCalled();
    expect(getUserMock).not.toHaveBeenCalled();
  });

  it("fails closed when the ssr client reports no session", async () => {
    setCookie("sb-portal-auth", "some-cookie");
    getSessionMock.mockResolvedValue({ data: { session: null } });
    const { getPortalSession } = await import("../supabase-server");
    const result = await getPortalSession();
    expect(result).toBeNull();
    expect(getUserMock).not.toHaveBeenCalled();
  });

  it("gives the ssr client a well-formed session cookie, and an empty one in place of a malformed session", async () => {
    const wellFormed = JSON.stringify({ access_token: "a.b.c", refresh_token: "r", expires_at: 1, user: {} });
    getSessionMock.mockResolvedValue({ data: { session: null } });
    const { getPortalSession } = await import("../supabase-server");
    for (const [sent, read] of [[wellFormed, wellFormed], [wellFormed.replace("{}", '"x"'), ""]]) {
      setCookie("sb-portal-auth", sent);
      createServerClientMock.mockClear();
      expect(await getPortalSession()).toBeNull();
      const [, , options] = createServerClientMock.mock.calls[0] as unknown as [string, string, { cookies: { getAll: () => Promise<unknown> } }];
      expect(await options.cookies.getAll()).toEqual([{ name: "sb-portal-auth", value: read }]);
    }
  });

  it("validates the ssr session server-side and authorizes queries under it", async () => {
    setCookie("sb-portal-auth", "valid-ssr-cookie");
    const accessToken = "sample-access-value";
    getSessionMock.mockResolvedValue({
      data: { session: { access_token: accessToken } },
    });
    getUserMock.mockResolvedValue({ data: { user: { id: "u1", email: "a@b.c" } }, error: null });
    const { getPortalSession } = await import("../supabase-server");
    const session = await getPortalSession();
    expect(session).not.toBeNull();
    expect(session?.user.id).toBe("u1");
    // getUser validates against the auth server — with the session value.
    expect(getUserMock).toHaveBeenCalledWith(accessToken);
    // Queries run with the user's session on the Authorization header (RLS).
    expect(createClientMock).toHaveBeenCalledWith(
      "https://example.supabase.co",
      "test-publishable-key",
      expect.objectContaining({
        global: expect.objectContaining({
          headers: { Authorization: `Bearer ${accessToken}` },
          fetch: expect.any(Function),
        }),
      }),
    );
  });

  it("fails closed when getUser rejects the ssr session value", async () => {
    setCookie("sb-portal-auth", "valid-shape-but-revoked");
    getSessionMock.mockResolvedValue({
      data: { session: { access_token: "sample-revoked-value" } },
    });
    getUserMock.mockResolvedValue({ data: { user: null }, error: { message: "invalid claim" } });
    const { getPortalSession } = await import("../supabase-server");
    const result = await getPortalSession();
    expect(result).toBeNull();
  });

  it("verifies session locally with valid JWT when token has >60s until expiry (0 getUser network calls)", async () => {
    setCookie("sb-portal-auth", "valid-local-token");
    const futureExpiry = Math.floor(Date.now() / 1000) + 3600;
    const accessToken = makeTestJwt({
      sub: TEST_SUB_UUID,
      aud: "authenticated",
      exp: futureExpiry,
      email: "local@expanpress.com",
    });
    getSessionMock.mockResolvedValue({
      data: {
        session: {
          access_token: accessToken,
          expires_at: futureExpiry,
          user: { id: "unverified-user", email: "unverified@expanpress.com" },
        },
      },
    });

    const { getPortalSession } = await import("../supabase-server");
    const session = await getPortalSession();
    expect(session).not.toBeNull();
    expect(session?.user.id).toBe(TEST_SUB_UUID);
    expect(session?.user.email).toBe("local@expanpress.com");
    // Local verification succeeded without any getUser network round-trip!
    expect(getUserMock).not.toHaveBeenCalled();
  });

  it("falls back to validateJwt (getUser) when token expires within 60s", async () => {
    setCookie("sb-portal-auth", "near-expiry-token");
    const soonExpiry = Math.floor(Date.now() / 1000) + 30; // 30s remaining
    const accessToken = makeTestJwt({
      sub: TEST_SUB_UUID,
      aud: "authenticated",
      exp: soonExpiry,
      email: "near@expanpress.com",
    });
    getSessionMock.mockResolvedValue({
      data: {
        session: {
          access_token: accessToken,
          expires_at: soonExpiry,
          user: { id: TEST_SUB_UUID, email: "near@expanpress.com" },
        },
      },
    });
    getUserMock.mockResolvedValue({ data: { user: { id: TEST_SUB_UUID, email: "near@expanpress.com" } }, error: null });

    const { getPortalSession } = await import("../supabase-server");
    const session = await getPortalSession();
    expect(session).not.toBeNull();
    expect(getUserMock).toHaveBeenCalledWith(accessToken);
  });

  it("derives user identity strictly from verified JWT payload claims rather than unverified cookie session.user", async () => {
    setCookie("sb-portal-auth", "tampered-cookie-token");
    const futureExpiry = Math.floor(Date.now() / 1000) + 3600;
    const accessToken = makeTestJwt({
      sub: TEST_SUB_UUID,
      aud: "authenticated",
      exp: futureExpiry,
      email: "creator@expanpress.com",
    });
    getSessionMock.mockResolvedValue({
      data: {
        session: {
          access_token: accessToken,
          expires_at: futureExpiry,
          // Cookie has unverified/tampered identity
          user: { id: "attacker-id", email: "attacker@spoofed.com" },
        },
      },
    });

    const { getPortalSession } = await import("../supabase-server");
    const session = await getPortalSession();
    expect(session).not.toBeNull();
    expect(session?.user.id).toBe(TEST_SUB_UUID);
    expect(session?.user.email).toBe("creator@expanpress.com");
    expect(getUserMock).not.toHaveBeenCalled();
  });

  it("falls back to validateJwt (getUser) when JWT payload has non-UUID sub or wrong aud", async () => {
    setCookie("sb-portal-auth", "bad-claims-token");
    const futureExpiry = Math.floor(Date.now() / 1000) + 3600;
    const badToken = makeTestJwt({
      sub: "not-a-valid-uuid",
      aud: "authenticated",
      exp: futureExpiry,
    });
    getSessionMock.mockResolvedValue({
      data: {
        session: {
          access_token: badToken,
          expires_at: futureExpiry,
        },
      },
    });
    getUserMock.mockResolvedValue({ data: { user: { id: "u-online-fallback" } }, error: null });

    const { getPortalSession } = await import("../supabase-server");
    const session = await getPortalSession();
    expect(session).not.toBeNull();
    expect(getUserMock).toHaveBeenCalledWith(badToken);
  });

  it("falls back to validateJwt (getUser) when token is malformed", async () => {
    setCookie("sb-portal-auth", "malformed-jwt");
    getSessionMock.mockResolvedValue({
      data: {
        session: {
          access_token: "not-a-valid-jwt",
        },
      },
    });
    getUserMock.mockResolvedValue({ data: { user: { id: "u-online-fallback" } }, error: null });

    const { getPortalSession } = await import("../supabase-server");
    const session = await getPortalSession();
    expect(session).not.toBeNull();
    expect(getUserMock).toHaveBeenCalledWith("not-a-valid-jwt");
  });

  it("falls back to validateJwt (getUser) when signature is signed with wrong secret (adversarial forged token)", async () => {
    setCookie("sb-portal-auth", "forged-secret-token");
    const futureExpiry = Math.floor(Date.now() / 1000) + 3600;
    const forgedToken = makeTestJwt(
      { sub: TEST_SUB_UUID, aud: "authenticated", exp: futureExpiry, email: "victim@expanpress.com" },
      { secret: "wrong-hmac-key-fixture-32-chars-long" },
    );
    expect(decodeAndVerifyJwt(forgedToken)).toBeNull();
    getSessionMock.mockResolvedValue({
      data: {
        session: {
          access_token: forgedToken,
          expires_at: futureExpiry,
        },
      },
    });
    // Online check fails because auth server knows the real secret and rejects forged signature
    getUserMock.mockResolvedValue({ data: { user: null }, error: { message: "invalid signature" } });

    const { getPortalSession } = await import("../supabase-server");
    const session = await getPortalSession();
    // Must fail closed (null)
    expect(session).toBeNull();
    expect(getUserMock).toHaveBeenCalledWith(forgedToken);
  });

  it("falls back to validateJwt (getUser) and rejects when payload claim is tampered with original signature", async () => {
    setCookie("sb-portal-auth", "tampered-payload-token");
    const futureExpiry = Math.floor(Date.now() / 1000) + 3600;
    const validToken = makeTestJwt({ sub: TEST_SUB_UUID, aud: "authenticated", exp: futureExpiry });
    const [header, , sig] = validToken.split(".");
    const tamperedPayload = Buffer.from(
      JSON.stringify({ sub: "00000000-0000-0000-0000-000000000000", aud: "authenticated", exp: futureExpiry }),
    ).toString("base64url");
    const tamperedToken = `${header}.${tamperedPayload}.${sig}`;

    expect(decodeAndVerifyJwt(tamperedToken)).toBeNull();
    getSessionMock.mockResolvedValue({
      data: {
        session: {
          access_token: tamperedToken,
          expires_at: futureExpiry,
        },
      },
    });
    getUserMock.mockResolvedValue({ data: { user: null }, error: { message: "signature mismatch" } });

    const { getPortalSession } = await import("../supabase-server");
    const session = await getPortalSession();
    expect(session).toBeNull();
    expect(getUserMock).toHaveBeenCalledWith(tamperedToken);
  });

  it("falls back to validateJwt (getUser) when alg is none (adversarial alg:none attack)", async () => {
    setCookie("sb-portal-auth", "none-alg-token");
    const futureExpiry = Math.floor(Date.now() / 1000) + 3600;
    const noneToken = makeTestJwt(
      { sub: TEST_SUB_UUID, aud: "authenticated", exp: futureExpiry },
      { alg: "none", rawSignature: "" },
    );
    expect(decodeAndVerifyJwt(noneToken)).toBeNull();
    getSessionMock.mockResolvedValue({
      data: {
        session: {
          access_token: noneToken,
          expires_at: futureExpiry,
        },
      },
    });
    getUserMock.mockResolvedValue({ data: { user: null }, error: { message: "unsupported algorithm" } });

    const { getPortalSession } = await import("../supabase-server");
    const session = await getPortalSession();
    expect(session).toBeNull();
    expect(getUserMock).toHaveBeenCalledWith(noneToken);
  });

  it.each(ASYMMETRIC_ALG_FIXTURES)(
    "%s token: rejected locally, getUser called, online auth rejects: fails closed to null",
    async (alg) => {
      setCookie("sb-portal-auth", `asym-${alg}-token`);
      const futureExpiry = Math.floor(Date.now() / 1000) + 3600;
      const token = makeTestJwt({ sub: TEST_SUB_UUID, aud: "authenticated", exp: futureExpiry }, { alg });
      expect(token.split(".")[2]).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(decodeAndVerifyJwt(token)).toBeNull();
      getSessionMock.mockResolvedValue({ data: { session: { access_token: token, expires_at: futureExpiry } } });
      getUserMock.mockResolvedValue({ data: { user: null }, error: { name: "AuthApiError", message: "invalid JWT", status: 401 } });

      const { getPortalSession } = await import("../supabase-server");
      expect(await getPortalSession()).toBeNull();
      expect(getUserMock).toHaveBeenCalledWith(token);
    },
  );

  it("fails closed to validateJwt (getUser) when SUPABASE_JWT_SECRET is missing or empty", async () => {
    vi.stubEnv("SUPABASE_JWT_SECRET", "");
    setCookie("sb-portal-auth", "no-secret-env-token");
    const futureExpiry = Math.floor(Date.now() / 1000) + 3600;
    const validToken = makeTestJwt({ sub: TEST_SUB_UUID, aud: "authenticated", exp: futureExpiry });
    expect(decodeAndVerifyJwt(validToken)).toBeNull();
    getSessionMock.mockResolvedValue({
      data: {
        session: {
          access_token: validToken,
          expires_at: futureExpiry,
        },
      },
    });
    getUserMock.mockResolvedValue({ data: { user: { id: TEST_SUB_UUID } }, error: null });

    const { getPortalSession } = await import("../supabase-server");
    const session = await getPortalSession();
    expect(session).not.toBeNull();
    // Without the local secret, it MUST fall back to getUser online verification
    expect(getUserMock).toHaveBeenCalledWith(validToken);
  });

  it("sends user JWT Authorization header on the query client for RLS enforcement", async () => {
    setCookie("sb-portal-auth", "user-rls-token");
    const futureExpiry = Math.floor(Date.now() / 1000) + 3600;
    const accessToken = makeTestJwt(
      { sub: TEST_SUB_UUID, aud: "authenticated", exp: futureExpiry },
      { secret: MOCK_HMAC_KEY },
    );
    getSessionMock.mockResolvedValue({
      data: { session: { access_token: accessToken, expires_at: futureExpiry } },
    });
    getUserMock.mockResolvedValue({ data: { user: { id: TEST_SUB_UUID } }, error: null });
    const { getPortalSession } = await import("../supabase-server");
    createClientMock.mockClear();

    const session = await getPortalSession();
    expect(session).not.toBeNull();
    expect(createClientMock).toHaveBeenCalledTimes(1);
    expect(createClientMock).toHaveBeenLastCalledWith(
      "https://example.supabase.co",
      "test-publishable-key",
      expect.objectContaining({
        global: expect.objectContaining({
          headers: { Authorization: `Bearer ${accessToken}` },
        }),
      }),
    );
  });

  it("clears all portal auth cookies on sign-out", async () => {
    setCookie("sb-portal-auth", "auth-token-main");
    setCookie("sb-portal-auth.0", "chunk-0");
    setCookie("sb-portal-auth.1", "chunk-1");
    setCookie("unrelated-cookie", "keep-me");

    const { clearPortalCookies } = await import("../supabase-server");
    await clearPortalCookies();

    expect(cookieStore.has("sb-portal-auth")).toBe(false);
    expect(cookieStore.has("sb-portal-auth.0")).toBe(false);
    expect(cookieStore.has("sb-portal-auth.1")).toBe(false);
    expect(cookieStore.has("unrelated-cookie")).toBe(true);
  });

  it("logs error name only (even in production) and returns null when session read throws", async () => {
    vi.stubEnv("NODE_ENV", "production");
    setCookie("sb-portal-auth", "corrupt-cookie-secret-val");
    const err = new SyntaxError("Unexpected token in cookie sb-portal-auth=secret-jwt-token");
    getSessionMock.mockRejectedValueOnce(err);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { getPortalSession } = await import("../supabase-server");
      const result = await getPortalSession();
      expect(result).toBeNull();
      expect(errorSpy).toHaveBeenCalledTimes(1);
      const logged = String(errorSpy.mock.calls[0]?.[0] ?? "");
      expect(logged).toContain("SyntaxError");
      expect(logged).not.toContain("\n");
      expect(logged).not.toContain("secret-jwt-token");
      expect(logged).not.toContain("Unexpected token");
      expect(logged).not.toContain("corrupt-cookie-secret-val");
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("logs UnknownError and returns null when session read throws a raw string", async () => {
    vi.stubEnv("NODE_ENV", "production");
    setCookie("sb-portal-auth", "corrupt-cookie");
    getSessionMock.mockRejectedValueOnce("bearer-secret-token-body");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { getPortalSession } = await import("../supabase-server");
      const result = await getPortalSession();
      expect(result).toBeNull();
      expect(errorSpy).toHaveBeenCalledTimes(1);
      const logged = String(errorSpy.mock.calls[0]?.[0] ?? "");
      expect(logged).toContain("UnknownError");
      expect(logged).not.toContain("bearer-secret-token-body");
    } finally {
      errorSpy.mockRestore();
    }
  });
});

// Argon F-08: the read-only session may hydrate from a locally valid JWT, but mutations and
// admin access must verify the session with the auth server, so a revoked session is refused.
describe("getVerifiedPortalSession (Argon F-08 revocation-safe)", () => {
  beforeEach(() => {
    cookieStore.clear();
    getUserMock.mockReset();
    getSessionMock.mockReset();
    createClientMock.mockClear();
    createServerClientMock.mockClear();
    vi.stubEnv("SUPABASE_JWT_SECRET", MOCK_HMAC_KEY);
    vi.stubEnv("NODE_ENV", "test");
  });

  function locallyValidSession(): string {
    const futureExpiry = Math.floor(Date.now() / 1000) + 3600;
    const accessToken = makeTestJwt({ sub: TEST_SUB_UUID, aud: "authenticated", exp: futureExpiry, email: "rev@expanpress.com" });
    setCookie("sb-portal-auth", "revocable-session");
    getSessionMock.mockResolvedValue({ data: { session: { access_token: accessToken, expires_at: futureExpiry } } });
    return accessToken;
  }

  it("refuses a locally valid JWT that the auth server rejects (revoked session)", async () => {
    const accessToken = locallyValidSession();
    getUserMock.mockResolvedValue({ data: { user: null }, error: { message: "invalid JWT: session revoked" } });
    const { getVerifiedPortalSession } = await import("../supabase-server");
    expect(await getVerifiedPortalSession()).toBeNull();
    expect(getUserMock).toHaveBeenCalledWith(accessToken);
  });

  it("the read-only session still hydrates the same revoked token locally (no network)", async () => {
    locallyValidSession();
    getUserMock.mockResolvedValue({ data: { user: null }, error: { message: "invalid JWT: session revoked" } });
    const { getPortalSession } = await import("../supabase-server");
    const session = await getPortalSession();
    expect(session?.user.id).toBe(TEST_SUB_UUID);
    expect(getUserMock).not.toHaveBeenCalled();
  });

  it("refuses a locally valid session while the auth service is down, and reports the outage once", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    captureException.mockReset();
    resetDownloadReportThrottle();
    locallyValidSession();
    getUserMock.mockResolvedValue({ data: { user: null }, error: { name: "AuthRetryableFetchError", status: 503, message: "down" } });
    const { getVerifiedPortalSession } = await import("../supabase-server");
    expect(await getVerifiedPortalSession()).toBeNull();
    expect(captureException).toHaveBeenCalledTimes(1);
  });

  it("returns the server-confirmed user when the auth server accepts the session", async () => {
    const accessToken = locallyValidSession();
    getUserMock.mockResolvedValue({ data: { user: { id: "server-user", email: "ok@expanpress.com" } }, error: null });
    const { getVerifiedPortalSession } = await import("../supabase-server");
    const session = await getVerifiedPortalSession();
    expect(session?.user.id).toBe("server-user");
    expect(getUserMock).toHaveBeenCalledWith(accessToken);
  });

  it("returns null without any network call when there is no ssr cookie", async () => {
    const { getVerifiedPortalSession } = await import("../supabase-server");
    expect(await getVerifiedPortalSession()).toBeNull();
    expect(getUserMock).not.toHaveBeenCalled();
  });
});

// The read always fails closed. An auth service or setup fault is reported; a refused or malformed session is the visitor's own.
describe("session faults", () => {
  let consoleError: ReturnType<typeof vi.spyOn>;
  const reports = () => captureException.mock.calls.map(([error]) => (error as Error).message);
  const down = { name: "AuthRetryableFetchError", status: 503, message: "down" };
  const refused = (code: string, status: number) => ({ name: "AuthApiError", status, code, message: "refused" });
  const good = { data: { user: { id: "u1" } }, error: null };

  beforeEach(() => {
    cookieStore.clear();
    setCookie("sb-portal-auth", "x");
    captureException.mockReset();
    consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    consoleError.mockClear();
    resetDownloadReportThrottle();
    getSessionMock.mockReset().mockResolvedValue({ data: { session: { access_token: "not-local" } }, error: null });
    getUserMock.mockReset().mockResolvedValue(good);
  });

  it.each([
    ["the refresh is refused", () => getSessionMock.mockResolvedValue({ data: { session: null }, error: refused("refresh_token_not_found", 400) }), []],
    ["the refresh hits an outage", () => getSessionMock.mockResolvedValue({ data: { session: null }, error: down }), ["auth session_read failed: AuthRetryableFetchError, status 503"]],
    ["the token is refused", () => getUserMock.mockResolvedValue({ data: { user: null }, error: refused("bad_jwt", 403) }), []],
    ["the token check hits an outage", () => getUserMock.mockResolvedValue({ data: { user: null }, error: down }), ["auth session_verify failed: AuthRetryableFetchError, status 503"]],
    ["the setup is missing", () => createServerClientMock.mockImplementationOnce(() => { throw new Error("url required"); }), ["auth session_client failed: Error"]],
    ["the token check throws", () => getUserMock.mockRejectedValue(new TypeError("boom")), ["auth session_verify failed: TypeError"]],
  ])("getPortalSession is null when %s", async (_, arrange, expected) => {
    arrange();
    const { getPortalSession } = await import("../supabase-server");
    expect(await getPortalSession()).toBeNull();
    expect(reports()).toEqual(expected);
  });

  it("logs a malformed cookie by name only and does not report it", async () => {
    getSessionMock.mockRejectedValue(new SyntaxError("secret cookie text"));
    const { getPortalSession } = await import("../supabase-server");
    expect(await getPortalSession()).toBeNull();
    expect(reports()).toEqual([]);
    expect(consoleError.mock.calls).toEqual([["[supabase-server] ssr session read failed: SyntaxError"]]);
  });

  it.each([
    ["revoked", refused("session_not_found", 403), []],
    ["an outage", down, ["auth session_verify failed: AuthRetryableFetchError, status 503"]],
  ])("getVerifiedPortalSession is null when its own check answers %s", async (_, error, expected) => {
    getUserMock.mockResolvedValueOnce(good).mockResolvedValueOnce({ data: { user: null }, error });
    const { getVerifiedPortalSession } = await import("../supabase-server");
    expect(await getVerifiedPortalSession()).toBeNull();
    expect(reports()).toEqual(expected);
  });
});
