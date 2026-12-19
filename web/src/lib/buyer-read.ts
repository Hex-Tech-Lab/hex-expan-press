import { GLOBAL } from "../../../payments/src/settings_registry";

/**
 * Audit H4 (2026-12-19): each Supabase read a buyer waits on gets its own deadline (registry payments.buyer_db_read_timeout_ms).
 * An aborted read comes back as the query's error, so the caller's existing 503 or 500 path answers and reports it. Every
 * PostgREST builder has abortSignal; a stand-in without it (a unit-test double) is passed through unchanged.
 */
export function buyerRead<B>(query: B): B {
  const withSignal = (query as { abortSignal?: (signal: AbortSignal) => B }).abortSignal;
  return typeof withSignal === "function" ? withSignal.call(query, AbortSignal.timeout(GLOBAL.payments.buyer_db_read_timeout_ms)) : query;
}
