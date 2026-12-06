/**
 * Test harness for the database target guard (payments/src/supabase_admin.ts).
 *
 * Selects the "test" target and answers the guard's one-time key check for the test project only, through the guard's own
 * transport seam (setDatabaseTargetFetch), so suites that stub global fetch are not asked for the health check. The guard's
 * logic (URL ref match, key acceptance, selector failures) is covered by payments/test/supabase_target.test.ts.
 *
 * The test project ref is the expected test ref in the settings registry (payments.database_target.expected_ref_test).
 */
import { setDatabaseTargetFetch } from "../../payments/src/supabase_admin";

const TEST_PROJECT_HEALTH = "https://wmagphohfsbjolssqctf.supabase.co/auth/v1/health";

process.env.SUPABASE_TARGET_ENV = "test";

setDatabaseTargetFetch(async (url) => ({ status: url === TEST_PROJECT_HEALTH ? 200 : 401 }));

// A test must never reach a real Supabase project. Any other request to a *.supabase.co host that is not mocked fails here,
// loudly, instead of touching the sandbox database.
const realFetch = globalThis.fetch;
globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (/^https:\/\/[a-z0-9-]+\.supabase\.co(\/|$)/.test(url)) {
    return Promise.reject(new Error(`test attempted an unmocked Supabase request: ${url.split("?")[0]}`));
  }
  return realFetch(input, init);
}) as typeof fetch;
