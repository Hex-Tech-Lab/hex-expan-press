/**
 * Test harness for the database target guard (payments/src/supabase_admin.ts).
 *
 * Selects the "test" target and answers the guard's one-time key check for the test project only. The guard's own logic
 * (URL ref match, key acceptance, selector failures) is covered by payments/test/supabase_target.test.ts. Every other suite
 * runs through this harness so fixtures with fake Supabase URLs are not refused by the guard.
 *
 * The test project ref is the expected test ref in the settings registry (payments.database_target.expected_ref_test).
 */

const TEST_PROJECT_HEALTH = "https://wmagphohfsbjolssqctf.supabase.co/auth/v1/health";

process.env.SUPABASE_TARGET_ENV = "test";

const realFetch = globalThis.fetch;

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url === TEST_PROJECT_HEALTH) return new Response("{}", { status: 200 });
  if (url.endsWith("/auth/v1/health")) return new Response("{}", { status: 401 });
  return realFetch(input, init);
}) as typeof fetch;
