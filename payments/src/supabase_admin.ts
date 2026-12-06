/**
 * Single source for service-role Supabase clients (sprint 12 Task 3 — debt
 * extraction from ledger.ts's 7× `SUPABASE_URL/SECRET_KEY guard + dynamic
 * import + createClient` pattern).
 *
 * Returns the client, or NULL when SUPABASE_URL/SUPABASE_SECRET_KEY are
 * unconfigured. The CALLER owns the null policy — that is deliberate, because
 * the correct behavior differs per call site and must NOT be flattened:
 *   * money-path writes fail CLOSED (throw → 500 → provider retries),
 *   * tolerant lookups return null (treated as "no ledger yet"),
 *   * inbox writes always throw (a 202 without a durable row drops the event).
 *
 * The dynamic import stays INSIDE this helper so `vi.mock("@supabase/supabase-js")`
 * in tests keeps intercepting client construction.
 */

import { createHash } from "node:crypto";
import { GLOBAL } from "./settings_registry";
import { assertSupabaseTarget, selectExpectedRef } from "./supabase_target";

type SupabaseClient = import("@supabase/supabase-js").SupabaseClient;

/** Receives every database target failure: a refusal (SupabaseTargetError) and any other error raised while checking the target,
 *  such as a missing registry section. The web layer installs the Sentry reporter at boot (setDatabaseTargetReporter).
 *  The default writes to console.error, so a failure is never silent even when no reporter is installed. */
export type DatabaseTargetReporter = (err: Error) => void;
let reporter: DatabaseTargetReporter = (err) => {
  console.error(`[database-target] ${err.message}`);
};
export function setDatabaseTargetReporter(fn: DatabaseTargetReporter): void {
  reporter = fn;
}

// A verified (URL, key) pair is checked once per process. A refusal is never cached, so a misconfigured
// target is refused and reported on every call until it is fixed. The key enters the cache only as a SHA-256 digest.
const verified = new Map<string, Promise<string>>();

/** The transport for the one-time key check. Production uses global fetch; the test harness installs its own answer for the
 *  test project, so a suite that stubs global fetch with sequential mocks does not receive the health call. */
export type DatabaseTargetFetch = (input: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => Promise<{ status: number }>;
// Only the status is read, so the body is cancelled to release the connection; a failure here is a failed check (health_unreachable).
export const defaultTargetFetch: DatabaseTargetFetch = async (input, init) => {
  const res = await fetch(input, init);
  await res.body?.cancel();
  return { status: res.status };
};
let targetFetch: DatabaseTargetFetch = defaultTargetFetch;
export function setDatabaseTargetFetch(fn: DatabaseTargetFetch): void {
  targetFetch = fn;
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

/** Returns the verified origin. The caller builds its client from this origin, the one the health check was run against. */
async function verifyTarget(url: string, key: string): Promise<string> {
  // The registry read sits inside the guard too: a broken registry section is a failure to report, not a silent throw.
  let cacheKey: string;
  try {
    const db = GLOBAL.payments.database_target;
    // The selected target is part of the key, so a changed SUPABASE_TARGET_ENV is checked again rather than served from cache.
    const target = process.env[db.environment_env] ?? "";
    cacheKey = `${target}|${url}|${createHash("sha256").update(key).digest("hex")}`;
  } catch (err) {
    const error = toError(err);
    console.error(`[database-target] ${error.message}`);
    reporter(error);
    throw error;
  }
  const cached = verified.get(cacheKey);
  if (cached) return cached;
  const attempt = (async () => {
    try {
      const db = GLOBAL.payments.database_target;
      const expectedRef = selectExpectedRef({
        envName: db.environment_env,
        envValue: process.env[db.environment_env],
        refs: { test: db.expected_ref_test, production: db.expected_ref_production },
      });
      return await assertSupabaseTarget({
        url,
        key,
        expectedRef,
        fetchImpl: (input, init) => targetFetch(input, init),
        timeoutMs: db.health_timeout_ms,
      });
    } catch (err) {
      const error = toError(err);
      console.error(`[database-target] ${error.message}`);
      reporter(error);
      throw error;
    }
  })();
  // The entry is stored before the attempt can settle: a synchronous refusal runs inside the IIFE above, so no delete may run
  // before this set. A refusal drops its own entry once it has settled, so the next call checks again and reports again.
  verified.set(cacheKey, attempt);
  attempt.catch(() => {
    if (verified.get(cacheKey) === attempt) verified.delete(cacheKey);
  });
  return attempt;
}

/** Checks the (URL, key) pair against the selected target, for callers that make their own REST requests with the key. */
export async function assertDatabaseTarget(url: string, key: string): Promise<void> {
  await verifyTarget(url, key);
}

// Coalesce simultaneous dynamic imports on the same tick without caching across sequential calls
// (preserves per-test vi.doMock("@supabase/supabase-js") overrides while avoiding concurrent SSR loader deadlocks).
let inflightSupabaseImport: Promise<typeof import("@supabase/supabase-js")> | null = null;

export async function getSupabaseAdmin(): Promise<SupabaseClient | null> {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SECRET_KEY;
  if (!url || !key) return null;
  const origin = await verifyTarget(url, key);
  if (!inflightSupabaseImport) {
    inflightSupabaseImport = import("@supabase/supabase-js").finally(() => {
      inflightSupabaseImport = null;
    });
  }
  const { createClient } = await inflightSupabaseImport;
  return createClient(origin, key);
}
