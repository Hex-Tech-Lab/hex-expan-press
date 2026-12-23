import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServerClient } from "@supabase/ssr";
import { SESSION_COOKIE, safeSessionCookies } from "../session-cookies";

// PR 185: a hand-written session cookie made the auth client's own startup step reject with nobody awaiting it.
type Cookie = { name: string; value: string };
const encode = (session: unknown): string => `base64-${Buffer.from(JSON.stringify(session)).toString("base64url")}`;
const later = () => Math.floor(Date.now() / 1000) + 3600;
const good = () => ({ access_token: "a.b.c", refresh_token: "r", expires_at: later(), user: { id: "u" } });

/** What escapes every catch when the real client loads these cookies. */
async function escapes(cookies: Cookie[], guard: boolean): Promise<unknown[]> {
  const escaped: unknown[] = [];
  const existing = process.listeners("unhandledRejection");
  const note = (reason: unknown) => void escaped.push(reason);
  process.removeAllListeners("unhandledRejection");
  process.on("unhandledRejection", note);
  try {
    const refused = async () => new Response(JSON.stringify({ code: "refresh_token_not_found", message: "no" }), { status: 400 });
    const client = createServerClient("https://auth.test", "key", {
      cookieOptions: { name: SESSION_COOKIE },
      global: { fetch: refused },
      cookies: { getAll: () => (guard ? safeSessionCookies(cookies) : cookies), setAll: () => undefined },
    });
    await client.auth.getSession().catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    process.off("unhandledRejection", note);
    for (const listener of existing) process.on("unhandledRejection", listener);
  }
  return escaped;
}

describe("safeSessionCookies", () => {
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ["a text user", { user: "x" }],
    ["a numeric user", { user: 5 }],
    ["an expired session with no refresh token", { refresh_token: "", expires_at: 1 }],
    ["an expired session with a null refresh token", { refresh_token: null, expires_at: 1 }],
  ])("keeps %s from rejecting outside every catch", async (_name, broken) => {
    const cookies = [{ name: SESSION_COOKIE, value: encode({ ...good(), ...broken }) }];
    expect(await escapes(cookies, false)).not.toHaveLength(0);
    expect(await escapes(cookies, true)).toEqual([]);
  });

  it("blanks every chunk of a broken session, keeps the names, and leaves other cookies alone", async () => {
    const value = encode({ ...good(), user: "x" });
    const verifier = { name: `${SESSION_COOKIE}-code-verifier`, value: "v" };
    const cookies = [{ name: `${SESSION_COOKIE}.0`, value: value.slice(0, 20) }, { name: `${SESSION_COOKIE}.1`, value: value.slice(20) }, verifier];
    expect(await safeSessionCookies(cookies)).toEqual([{ name: `${SESSION_COOKIE}.0`, value: "" }, { name: `${SESSION_COOKIE}.1`, value: "" }, verifier]);
  });

  it.each([
    ["a good session", () => encode(good())],
    ["a session without a user", () => encode({ ...good(), user: undefined })],
    ["a session with a null user", () => encode({ ...good(), user: null })],
    ["a session written as plain JSON", () => JSON.stringify(good())],
  ])("passes %s through unchanged", async (_name, value) => {
    const cookies = [{ name: SESSION_COOKIE, value: value() }];
    expect(await safeSessionCookies(cookies)).toBe(cookies);
  });

  it.each([
    ["text that does not decode", "base64-%%%"],
    ["JSON that is not an object", encode("x")],
    ["an object without tokens", encode({})],
  ])("blanks %s", async (_name, value) => {
    expect(await safeSessionCookies([{ name: SESSION_COOKIE, value }])).toEqual([{ name: SESSION_COOKIE, value: "" }]);
  });

  it("passes a visitor without a session through unchanged", async () => {
    const cookies = [{ name: "theme", value: "dark" }];
    expect(await safeSessionCookies(cookies)).toBe(cookies);
  });
});
