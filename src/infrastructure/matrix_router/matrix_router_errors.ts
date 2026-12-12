/**
 * Why the router refused to route. Checkout maps all_rails_down to the rails copy and every other cause to the generic retry copy (F5):
 * a Redis or counter outage must never read as "no payment rail is accepting orders". Each cause also gets its own Sentry reason.
 *   redis_unconfigured  Redis is not configured and the no-op mode is off (MATRIX_ROUTER_UNCONFIGURED_NOOP is not "true" for this runtime).
 *                       This applies in every runtime, deployed or not, so a non-deployed runtime with "false" also refuses.
 *   redis_unreachable   the breaker state could not be read from Redis (the read request failed).
 *   state_invalid       the breaker state read from Redis is malformed. Each malformed shape has its own Sentry reason (the path tag in
 *                       matrix_router.ts: state_read_failed for legacy JSON that does not parse, state_invalid_* for every other shape).
 *   counter_unreadable  the round-robin counter INCR failed.
 *   counter_invalid     INCR returned a value that is not a positive integer.
 *   all_rails_down      every rail in the routing context is marked down by the breaker.
 *   config_missing      MATRIX_ROUTER_UNCONFIGURED_NOOP is missing, not exactly "true" or "false", or "true" on a deployed runtime.
 */
export const MATRIX_ROUTER_UNAVAILABLE_CAUSES = [
  "redis_unconfigured",
  "redis_unreachable",
  "state_invalid",
  "counter_unreadable",
  "counter_invalid",
  "all_rails_down",
  "config_missing",
] as const;

export type MatrixRouterUnavailableCause = (typeof MATRIX_ROUTER_UNAVAILABLE_CAUSES)[number];

/**
 * Thrown when the router cannot route a request: every rail is marked down, or the breaker cannot run safely (no Redis in a deployed
 * runtime, an unreadable store, a missing setting). Its own module (not matrix_router.ts) so callers can test `instanceof` against it,
 * and so a module mock of the router cannot hide it. Callers map it to 503 (unavailable); they must not fall back to a rail the breaker
 * has taken out, or to a rail that was never checked.
 */
export class MatrixRouterUnavailableError extends Error {
  readonly code = "MATRIX_ROUTER_UNAVAILABLE";
  readonly namespace: string;
  readonly contextId: string;
  /** The cause of this refusal (see MATRIX_ROUTER_UNAVAILABLE_CAUSES). Set on every refusal; callers branch on it, not on the message. */
  readonly cause: MatrixRouterUnavailableCause;

  constructor(namespace: string, contextId: string, cause: MatrixRouterUnavailableCause) {
    super(`MatrixRouter: routing unavailable (${cause}) for ${namespace}/${contextId}`);
    this.name = "MatrixRouterUnavailableError";
    this.namespace = namespace;
    this.contextId = contextId;
    this.cause = cause;
  }
}
