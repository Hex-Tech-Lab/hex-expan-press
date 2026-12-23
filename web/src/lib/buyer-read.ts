import { GLOBAL } from "../../../payments/src/settings_registry";

/** The deadline signal for a read a buyer waits on, for a caller that passes a signal instead of a query (the split resolver). */
export const buyerReadSignal = (): AbortSignal => AbortSignal.timeout(GLOBAL.payments.buyer_db_read_timeout_ms);

/**
 * Audit H4 (2026-12-19): each Supabase read a buyer waits on gets its own deadline (registry payments.buyer_db_read_timeout_ms).
 * An aborted read comes back as the query's error, so the caller's existing 503 or 500 path answers and reports it. Every
 * PostgREST builder has abortSignal; a stand-in without it (a unit-test double) is passed through unchanged.
 */
export function buyerRead<B>(query: B): B {
  const withSignal = (query as { abortSignal?: (signal: AbortSignal) => B }).abortSignal;
  return typeof withSignal === "function" ? withSignal.call(query, buyerReadSignal()) : query;
}

/** Races a promise a buyer waits on (one with no abortSignal, such as a storage signer) against the same deadline. */
export async function withBuyerDeadline<T>(work: Promise<T>): Promise<{ timedOut: true } | { timedOut: false; value: T }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<{ timedOut: true }>((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true }), GLOBAL.payments.buyer_db_read_timeout_ms);
  });
  try {
    return await Promise.race([work.then((value) => ({ timedOut: false as const, value })), deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
