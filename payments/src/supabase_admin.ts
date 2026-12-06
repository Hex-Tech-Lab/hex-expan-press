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
const verified = new Map<string, Promise<void>>();

async function verifyTarget(url: string, key: string): Promise<void> {
  const cacheKey = `${url}|${createHash("sha256").update(key).digest("hex")}`;
  const cached = verified.get(cacheKey);
  if (cached) return cached;
  const db = GLOBAL.payments.database_target;
  const attempt = (async () => {
    try {
      const expectedRef = selectExpectedRef({
        envName: db.environment_env,
        envValue: process.env[db.environment_env],
        refs: { test: db.expected_ref_test, production: db.expected_ref_production },
      });
      await assertSupabaseTarget({
        url,
        key,
        expectedRef,
        fetchImpl: (input, init) => fetch(input, init),
        timeoutMs: db.health_timeout_ms,
      });
    } catch (err) {
      verified.delete(cacheKey);
      const error = err instanceof Error ? err : new Error(String(err));
      reporter(error);
      throw error;
    }
  })();
  verified.set(cacheKey, attempt);
  return attempt;
}

// Coalesce simultaneous dynamic imports on the same tick without caching across sequential calls
// (preserves per-test vi.doMock("@supabase/supabase-js") overrides while avoiding concurrent SSR loader deadlocks).
let inflightSupabaseImport: Promise<typeof import("@supabase/supabase-js")> | null = null;

export async function getSupabaseAdmin(): Promise<SupabaseClient | null> {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SECRET_KEY;
  if (!url || !key) return null;
  await verifyTarget(url, key);
  if (!inflightSupabaseImport) {
    inflightSupabaseImport = import("@supabase/supabase-js").finally(() => {
      inflightSupabaseImport = null;
    });
  }
  const { createClient } = await inflightSupabaseImport;
  return createClient(url, key);
}
