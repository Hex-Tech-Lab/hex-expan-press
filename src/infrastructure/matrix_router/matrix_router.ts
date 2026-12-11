import { expanRedis, isRedisRestConfigured } from "../redis/redis.client.ts";
import { ProviderRoute } from "../../domain/settings/settings.port.ts";
import { MatrixRouterUnavailableError, type MatrixRouterUnavailableCause } from "./matrix_router_errors.ts";
import { reportPaymentFault } from "../../../payments/src/fault_reporter.ts";
import { matrixRouterMode } from "../../../payments/src/settings_registry.ts";

/** The causes a failed breaker-state read can produce (a subset of MatrixRouterUnavailableCause). */
type DegradedCause = Extract<MatrixRouterUnavailableCause, "redis_unreachable" | "state_invalid">;

/** The Sentry reason (path tag) for each malformed stored state. Each one has its own branch in loadDownState. */
type InvalidStatePath =
  | "state_invalid_legacy_document"
  | "state_invalid_legacy_down_map"
  | "state_invalid_legacy_timestamp"
  | "state_invalid_provider_json"
  | "state_invalid_provider_document"
  | "state_invalid_provider_timestamp";

/**
 * Legacy single-key circuit-breaker shape (`matrix:${namespace}:${id}`), still read during rollout so any
 * already-open breaker written before per-provider keys is respected. New writes use per-provider keys so
 * concurrent marks for different providers cannot drop each other.
 */
interface RouterState {
  down?: Record<string, string>;
  updated_at: string;
}

interface ProviderDownState {
  down_until: string;
  updated_at: string;
}

type LoadDownStateResult =
  | { down: Record<string, string>; degraded: false }
  | { down: Record<string, string>; degraded: true; cause: DegradedCause };

/** Outcome of markProviderDown. Only "marked" means the breaker holds the mark. "degraded": the Redis save failed. "breaker_off": the
 *  explicit non-deployed no-op ran and nothing was written. Callers must treat every status except "marked" as not marked. */
export type MarkProviderDownResult = { status: "marked" } | { status: "degraded" } | { status: "breaker_off" };

const DEFAULT_DOWN_MS = 15 * 60 * 1000;

export class MatrixRouter {

  private static errorName(err: unknown): string {
    if (err instanceof Error && err.name) return err.name.replace(/[\r\n]+/g, " ").trim() || "Error";
    if (err !== null && typeof err === "object" && "name" in err && typeof (err as { name?: unknown }).name === "string") {
      const name = (err as { name: string }).name.replace(/[\r\n]+/g, " ").trim();
      if (name) return name;
    }
    return "UnknownError";
  }

  private static isRedisConfigured(): boolean {
    return isRedisRestConfigured();
  }

  // The mode is read on every entry point, so a missing or invalid setting refuses even while Redis is configured. Only a mode
  // that matrixRouterMode returns as unconfiguredNoop gets past the no-Redis refusal; matrixRouterMode itself refuses "true" on a
  // deployed runtime.
  private static modeOrRefuse(namespace: string, contextId: string): boolean {
    const mode = matrixRouterMode();
    if (!mode.ok) throw new MatrixRouterUnavailableError(namespace, contextId, "config_missing");
    return mode.unconfiguredNoop;
  }

  // The one no-Redis path for every entry point. Returns false when Redis is configured (the caller goes on to Redis). Without Redis
  // it returns true for the explicit no-op and refuses in every other case.
  private static takeNoRedisPath(namespace: string, contextId: string, operation: string): boolean {
    const noopAllowed = this.modeOrRefuse(namespace, contextId);
    if (this.isRedisConfigured()) return false;
    if (!noopAllowed) this.refuseWithoutRedis(namespace, contextId, operation);
    this.reportBreakerOff();
    return true;
  }

  // Without Redis the breaker keeps no state, so it cannot trip on an outage. The explicit no-op is reported once per process
  // at error level (Sentry), so the disabled breaker is never silent. The report says the breaker is off, not that Redis is absent.
  private static breakerOffReported = false;
  private static reportBreakerOff(): void {
    if (this.breakerOffReported) return;
    this.breakerOffReported = true;
    reportPaymentFault(new Error("provider breaker is off: MATRIX_ROUTER_UNCONFIGURED_NOOP=true on a non-deployed runtime, routing without breaker state"), {
      area: "matrix_router",
      level: "error",
      tags: { path: "breaker_disabled_no_redis" },
    });
  }

  // Routing without Redis and without the explicit no-op is refused on every call: the breaker has no state, so it is not
  // allowed to route. Each refusal is reported at error level, then answered with MatrixRouterUnavailableError (503).
  private static refuseWithoutRedis(namespace: string, contextId: string, operation: string): never {
    reportPaymentFault(new Error(`Redis REST is not configured: routing refused (${operation}), the breaker has no state`), {
      area: "matrix_router",
      level: "error",
      tags: { path: "refused_no_redis", operation },
    });
    throw new MatrixRouterUnavailableError(namespace, contextId, "redis_unconfigured");
  }

  // Sentry gets the original error NAME for grouping, and a fixed message. The raw message is never used: Upstash error text
  // can echo a response body, so it is not logged or reported.
  private static redactedError(err: unknown, message: string): Error {
    const reported = new Error(message);
    reported.name = this.errorName(err);
    return reported;
  }

  private static redisKey(namespace: string, id: string): string {
    return `matrix:${namespace}:${id}`;
  }

  private static providerDownKey(namespace: string, id: string, provider: string): string {
    return `matrix:${namespace}:${id}:down:${provider}`;
  }

  private static counterKey(namespace: string, id: string): string {
    return `matrix:${namespace}:${id}:counter`;
  }

  private static parseDownUntilMs(iso: unknown): number {
    if (typeof iso !== "string") throw new SyntaxError("Invalid breaker timestamp");
    const ms = new Date(iso).getTime();
    if (!Number.isFinite(ms)) throw new SyntaxError("Invalid breaker timestamp");
    return ms;
  }

  // A read that failed is reported (Sentry, error level, name only) and returns degraded with its cause. The caller refuses.
  private static degradedRead(err: unknown, cause: DegradedCause): LoadDownStateResult {
    console.warn(`[matrix_router] routing state read failed (degraded): ${this.errorName(err)}`);
    reportPaymentFault(this.redactedError(err, "routing state read failed"), {
      area: "matrix_router",
      level: "error",
      tags: { path: "state_read_failed" },
    });
    return { down: {}, degraded: true, cause };
  }

  // A stored value that parses but has an invalid shape is a degraded read with its own Sentry reason (the path tag), so each
  // malformed state can be told apart in Sentry. The cause stays state_invalid. Only the error name is logged or reported.
  private static invalidState(path: InvalidStatePath, err: unknown): LoadDownStateResult {
    console.warn(`[matrix_router] routing state invalid (degraded): ${this.errorName(err)} at ${path}`);
    reportPaymentFault(this.redactedError(err, "routing state invalid"), {
      area: "matrix_router",
      level: "error",
      tags: { path },
    });
    return { down: {}, degraded: true, cause: "state_invalid" };
  }

  private static async loadDownState(
    namespace: string,
    id: string,
    routes: ProviderRoute[],
    nowMs: number,
  ): Promise<LoadDownStateResult> {
    if (this.takeNoRedisPath(namespace, id, "loadDownState")) return { down: {}, degraded: false };
    const providers = [...new Set(routes.map((r) => r.provider))];
    let legacyRaw: string | null;
    let providerRaws: (string | null)[];
    try {
      [legacyRaw, ...providerRaws] = await Promise.all([
        expanRedis.get<string>(this.redisKey(namespace, id)),
        ...providers.map((provider) => expanRedis.get<string>(this.providerDownKey(namespace, id, provider))),
      ]);
    } catch (err) {
      return this.degradedRead(err, "redis_unreachable");
    }
    // Valid JSON is not enough: every shape is checked on its own branch, and each refusal has its own Sentry reason. A stored
    // value of "" is a stored value, not an absent mark, so it fails to parse and is refused. Only null or undefined means no mark.
    const down: Record<string, string> = {};
    if (legacyRaw !== null && legacyRaw !== undefined) {
      let legacyState: unknown;
      try {
        legacyState = JSON.parse(legacyRaw);
      } catch (err) {
        // Keeps the existing reason (state_read_failed) for a stored value that does not parse as JSON.
        return this.degradedRead(err, "state_invalid");
      }
      if (legacyState === null || typeof legacyState !== "object" || Array.isArray(legacyState)) {
        return this.invalidState("state_invalid_legacy_document", new SyntaxError("Invalid legacy breaker state"));
      }
      const legacyDown = (legacyState as RouterState).down;
      if (legacyDown !== undefined) {
        if (legacyDown === null || typeof legacyDown !== "object" || Array.isArray(legacyDown)) {
          return this.invalidState("state_invalid_legacy_down_map", new SyntaxError("Invalid legacy breaker down map"));
        }
        for (const [provider, iso] of Object.entries(legacyDown)) {
          let untilMs: number;
          try {
            untilMs = this.parseDownUntilMs(iso);
          } catch (err) {
            return this.invalidState("state_invalid_legacy_timestamp", err);
          }
          if (untilMs > nowMs) down[provider] = iso;
        }
      }
    }

    for (let i = 0; i < providers.length; i++) {
      const raw = providerRaws[i];
      if (raw === null || raw === undefined) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (err) {
        return this.invalidState("state_invalid_provider_json", err);
      }
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        return this.invalidState("state_invalid_provider_document", new SyntaxError("Invalid provider breaker state"));
      }
      const downUntil = (parsed as Partial<ProviderDownState>).down_until;
      let untilMs: number;
      try {
        untilMs = this.parseDownUntilMs(downUntil);
      } catch (err) {
        return this.invalidState("state_invalid_provider_timestamp", err);
      }
      if (untilMs > nowMs) down[providers[i]] = downUntil as string;
    }

    return { down, degraded: false };
  }

  /**
   * Zero-based round-robin position. INCR is one atomic Redis operation, so concurrent requests each receive a distinct
   * position (no lost update). The first call maps to index 0. A Redis failure does NOT fall back to a rail: the split
   * cannot be kept without the counter, so it is reported (Sentry, error level) and the request is refused with
   * MatrixRouterUnavailableError.
   */
  private static async nextIndex(namespace: string, id: string): Promise<number> {
    if (this.takeNoRedisPath(namespace, id, "nextIndex")) return 0;
    let value: number;
    try {
      value = await expanRedis.incr(this.counterKey(namespace, id));
    } catch (err) {
      reportPaymentFault(this.redactedError(err, "routing counter increment failed"), {
        area: "matrix_router",
        level: "error",
        tags: { path: "counter_read_failed" },
      });
      throw new MatrixRouterUnavailableError(namespace, id, "counter_unreadable");
    }
    // INCR returns a positive integer. Anything else would pick a rail by position, so it is refused, not used as an index.
    if (!Number.isSafeInteger(value) || value < 1) {
      reportPaymentFault(new Error("routing counter returned an invalid position"), {
        area: "matrix_router",
        level: "error",
        tags: { path: "counter_invalid" },
      });
      throw new MatrixRouterUnavailableError(namespace, id, "counter_invalid");
    }
    return value - 1;
  }

  private static liveRoutes(routes: ProviderRoute[], down: Record<string, string>): ProviderRoute[] {
    return routes.filter((r) => !(r.provider in down));
  }

  private static pickAtIndex(counter: number, routes: ProviderRoute[]): string {
    let sum = 0;
    const sorted = [...routes].sort((a, b) => b.weight - a.weight);
    for (const r of sorted) sum += r.weight;
    if (sum === 0) return sorted[0]?.provider;

    let target = counter % sum;
    for (const r of sorted) {
      if (target < r.weight) return r.provider;
      target -= r.weight;
    }
    return sorted[0].provider;
  }

  /**
   * Picks the provider for this request. Throws MatrixRouterUnavailableError when every rail is marked down, so the
   * caller can answer 503. A breaker-open rail is never returned, including when it is the only rail.
   */
  public static async getNextProvider(namespace: string, contextId: string, routes: ProviderRoute[]): Promise<string> {
    if (!routes || routes.length === 0) throw new Error("MatrixRouter: No routes provided.");

    const loaded = await this.loadDownState(namespace, contextId, routes, Date.now());
    if (loaded.degraded) throw new MatrixRouterUnavailableError(namespace, contextId, loaded.cause);

    const live = this.liveRoutes(routes, loaded.down);
    if (live.length === 0) throw new MatrixRouterUnavailableError(namespace, contextId, "all_rails_down");
    // One live rail has nothing to rotate, so skip the counter round trip.
    if (live.length === 1) return live[0].provider;

    const index = await this.nextIndex(namespace, contextId);
    return this.pickAtIndex(index, live);
  }

  /**
   * Marks a provider down for durationMs. A failed Redis save returns status "degraded". With no Redis it throws
   * MatrixRouterUnavailableError (refused, reported) unless the explicit non-deployed no-op mode is set, which returns "breaker_off".
   */
  public static async markProviderDown(namespace: string, contextId: string, provider: string, durationMs: number = DEFAULT_DOWN_MS): Promise<MarkProviderDownResult> {
    if (this.takeNoRedisPath(namespace, contextId, "markProviderDown")) return { status: "breaker_off" };
    const now = new Date();
    const safeDurationMs = Number.isFinite(durationMs) ? durationMs : DEFAULT_DOWN_MS;
    // ExpanRedisClient.set supports EX (integer seconds), not PX; keep exact ms expiry inside JSON.
    const exSeconds = safeDurationMs > 0 ? Math.max(1, Math.ceil(safeDurationMs / 1000)) : 1;
    try {
      // Built inside the try: toISOString() throws RangeError for an expiry past the Date maximum.
      const payload: ProviderDownState = {
        down_until: new Date(now.getTime() + safeDurationMs).toISOString(),
        updated_at: now.toISOString(),
      };
      await expanRedis.set(this.providerDownKey(namespace, contextId, provider), JSON.stringify(payload), exSeconds);
      return { status: "marked" };
    } catch (err) {
      // Non-fatal: a transient save failure only loses breaker state.
      console.warn(`[matrix_router] routing state save failed (degraded): ${this.errorName(err)}`);
      reportPaymentFault(this.redactedError(err, "routing state save failed"), {
        area: "matrix_router",
        level: "error",
        tags: { path: "state_save_failed" },
      });
      return { status: "degraded" };
    }
  }
}
