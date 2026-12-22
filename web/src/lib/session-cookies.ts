import { combineChunks, isChunkLike, stringFromBase64URL } from "@supabase/ssr";

/** The creator portal's session cookie (chunked as `.0`, `.1` when large). Every server client reads the same one. */
export const SESSION_COOKIE = "sb-portal-auth";

const BASE64_PREFIX = "base64-";

const isText = (value: unknown): boolean => typeof value === "string" && value !== "";

/** Null when the cookie does not decode to an object; the auth client already treats that as no session. */
function decodeSession(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw.startsWith(BASE64_PREFIX) ? stringFromBase64URL(raw.slice(BASE64_PREFIX.length)) : raw);
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * The request cookies, with a session cookie the auth client cannot handle blanked. Any visitor can write that cookie. createServerClient
 * loads it in a step nobody awaits, so a session without its tokens, or with a user that is not an object, rejects outside every
 * try/catch and can end the server process. Blanked, not dropped: the client reads an empty cookie as no session, and still sees the
 * names it must clear at the next sign-in.
 */
export async function safeSessionCookies<T extends { name: string; value: string }>(all: T[]): Promise<T[]> {
  const raw = await combineChunks(SESSION_COOKIE, (name) => all.find((cookie) => cookie.name === name)?.value);
  const session = raw ? decodeSession(raw) : null;
  if (!session) return all;
  const { access_token, refresh_token, user } = session;
  if (isText(access_token) && isText(refresh_token) && (user === undefined || user === null || typeof user === "object")) return all;
  return all.map((cookie) => (isChunkLike(cookie.name, SESSION_COOKIE) ? { ...cookie, value: "" } : cookie));
}
