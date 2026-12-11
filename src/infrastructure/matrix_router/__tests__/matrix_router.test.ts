import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MatrixRouter } from "../matrix_router.ts";
import { MatrixRouterUnavailableError } from "../matrix_router_errors.ts";
import type { ProviderRoute } from "../../../domain/settings/settings.port.ts";
import { expanRedis } from "../../redis/redis.client.ts";
import { reportPaymentFault } from "../../../../payments/src/fault_reporter.ts";
import { MATRIX_ROUTER_ENV_VARS } from "../../../../payments/src/settings_registry.ts";

// In-memory Redis with an atomic INCR (one synchronous step per call, like Redis). Only the client surface the router
// uses is faked; the real ExpanRedisClient is never reached.
const fake = vi.hoisted(() => ({
  configured: true,
  store: new Map<string, string>(),
  setKeys: [] as string[],
  getFail: false,
  setFail: false,
  incrFail: false,
  incrInvalid: false,
}));

vi.mock("../../redis/redis.client.ts", () => ({
  isRedisRestConfigured: () => fake.configured,
  expanRedis: {
    get: vi.fn(async (key: string) => {
      if (fake.getFail) throw new TypeError("redis get failed with token=secret-redis-cred");
      return fake.store.get(key) ?? null;
    }),
    set: vi.fn(async (key: string, value: string | number) => {
      if (fake.setFail) throw new RangeError("redis set failed with token=secret-redis-cred");
      fake.setKeys.push(key);
      fake.store.set(key, String(value));
      return "OK";
    }),
    incr: vi.fn(async (key: string) => {
      if (fake.incrFail) {
        const failure = new Error("upstash unreachable");
        failure.name = "UpstashTimeoutError";
        throw failure;
      }
      if (fake.incrInvalid) return Number.NaN;
      const next = Number(fake.store.get(key) ?? "0") + 1;
      fake.store.set(key, String(next));
      return next;
    }),
  },
}));

const NS = "payments";
const CTX = "product_1";

const routes3to1: ProviderRoute[] = [
  { provider: "paddle", weight: 3 },
  { provider: "polar", weight: 1 },
];

beforeEach(() => {
  fake.configured = true;
  fake.store.clear();
  fake.setKeys.length = 0;
  fake.getFail = false;
  fake.setFail = false;
  fake.incrFail = false;
  fake.incrInvalid = false;
  vi.clearAllMocks();
});

describe("MatrixRouter circuit breaker, single rail (no silent bypass)", () => {
  it("returns the only rail while it is healthy", async () => {
    const provider = await MatrixRouter.getNextProvider(NS, CTX, [{ provider: "paddle", weight: 1 }]);
    expect(provider).toBe("paddle");
  });

  it("throws MatrixRouterUnavailableError when the only rail is marked down, and never returns it", async () => {
    await MatrixRouter.markProviderDown(NS, CTX, "paddle");
    const attempt = MatrixRouter.getNextProvider(NS, CTX, [{ provider: "paddle", weight: 1 }]);
    await expect(attempt).rejects.toBeInstanceOf(MatrixRouterUnavailableError);
    await expect(attempt).rejects.toMatchObject({ code: "MATRIX_ROUTER_UNAVAILABLE", namespace: NS, contextId: CTX });
  });

  it("serves the rail again once its down window has passed", async () => {
    // A negative window is already expired, so the breaker must not hold the rail out.
    await MatrixRouter.markProviderDown(NS, CTX, "paddle", -1000);
    expect(vi.mocked(expanRedis.set)).toHaveBeenLastCalledWith(
      `matrix:${NS}:${CTX}:down:paddle`,
      expect.any(String),
      1,
    );
    await expect(MatrixRouter.getNextProvider(NS, CTX, [{ provider: "paddle", weight: 1 }])).resolves.toBe("paddle");
  });

  it("does not hold the rail down when durationMs is 0 (zero window expires immediately, exSeconds clamped to 1)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-17T12:00:00.000Z"));
    try {
      await MatrixRouter.markProviderDown(NS, CTX, "paddle", 0);
      expect(vi.mocked(expanRedis.set)).toHaveBeenLastCalledWith(
        `matrix:${NS}:${CTX}:down:paddle`,
        expect.any(String),
        1,
      );
      await expect(MatrixRouter.getNextProvider(NS, CTX, [{ provider: "paddle", weight: 1 }])).resolves.toBe("paddle");
      await expect(MatrixRouter.getNextProvider(NS, CTX, routes3to1)).resolves.toBe("paddle");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the single rail live when Redis is not configured, since there is no breaker state to read", async () => {
    fake.configured = false;
    await expect(MatrixRouter.getNextProvider(NS, CTX, [{ provider: "paddle", weight: 1 }])).resolves.toBe("paddle");
    expect(fake.setKeys).toHaveLength(0);
  });
});

describe("MatrixRouter circuit breaker, multiple rails", () => {
  it("routes around a rail that is marked down", async () => {
    await MatrixRouter.markProviderDown(NS, CTX, "paddle");
    const picks: string[] = [];
    for (let i = 0; i < 6; i++) picks.push(await MatrixRouter.getNextProvider(NS, CTX, routes3to1));
    expect(picks.every((p) => p === "polar")).toBe(true);
  });

  it("throws MatrixRouterUnavailableError when every rail is marked down", async () => {
    await MatrixRouter.markProviderDown(NS, CTX, "paddle");
    await MatrixRouter.markProviderDown(NS, CTX, "polar");
    await expect(MatrixRouter.getNextProvider(NS, CTX, routes3to1)).rejects.toBeInstanceOf(MatrixRouterUnavailableError);
  });

  it("keeps both providers marked down when markProviderDown is called concurrently for different providers", async () => {
    await Promise.all([
      MatrixRouter.markProviderDown(NS, CTX, "paddle"),
      MatrixRouter.markProviderDown(NS, CTX, "polar"),
    ]);

    await expect(MatrixRouter.getNextProvider(NS, CTX, routes3to1)).rejects.toBeInstanceOf(MatrixRouterUnavailableError);
    const routesWithThird: ProviderRoute[] = [...routes3to1, { provider: "stripe", weight: 1 }];
    await expect(MatrixRouter.getNextProvider(NS, CTX, routesWithThird)).resolves.toBe("stripe");
  });

  it("rejects an empty route list with a plain error, not the unavailable error", async () => {
    await expect(MatrixRouter.getNextProvider(NS, CTX, [])).rejects.toThrow("No routes provided");
  });
});

describe("MatrixRouter round-robin counter is atomic", () => {
  it("uses INCR for the counter, never a GET-modify-SET on the counter key", async () => {
    await MatrixRouter.getNextProvider(NS, CTX, routes3to1);
    expect(vi.mocked(expanRedis.incr)).toHaveBeenCalledWith(
      `matrix:${NS}:${CTX}:counter`,
    );
    expect(fake.setKeys.some((k) => k.endsWith(":counter"))).toBe(false);
  });

  it("gives concurrent requests distinct positions, so the 3:1 split is exact under concurrency", async () => {
    // 40 concurrent picks over a 3:1 weight sum of 4: an atomic counter gives exactly 30 / 10. A lost update
    // (read-modify-write) would let two requests read the same counter and skew the split.
    const picks = await Promise.all(Array.from({ length: 40 }, () => MatrixRouter.getNextProvider(NS, CTX, routes3to1)));
    const counts = picks.reduce<Record<string, number>>((acc, p) => ({ ...acc, [p]: (acc[p] ?? 0) + 1 }), {});
    expect(counts).toEqual({ paddle: 30, polar: 10 });
  });

  it("keeps the first pick on the highest-weight rail, as before", async () => {
    const first = await MatrixRouter.getNextProvider(NS, CTX, routes3to1);
    expect(first).toBe("paddle");
  });

  it("refuses to route when INCR fails: throws MatrixRouterUnavailableError, never the highest-weight rail", async () => {
    fake.incrFail = true;
    await expect(MatrixRouter.getNextProvider(NS, CTX, routes3to1)).rejects.toBeInstanceOf(MatrixRouterUnavailableError);
  });

  it("reports the INCR failure through reportPaymentFault at error level, with the error name only and no raw message", async () => {
    fake.incrFail = true;
    await expect(MatrixRouter.getNextProvider(NS, CTX, routes3to1)).rejects.toBeInstanceOf(MatrixRouterUnavailableError);
    const counterReports = vi
      .mocked(reportPaymentFault)
      .mock.calls.filter(([, ctx]) => (ctx as { tags?: { path?: string } }).tags?.path === "counter_read_failed");
    expect(counterReports).toHaveLength(1);
    const [reported, ctx] = counterReports[0] ?? [];
    expect(ctx).toEqual(expect.objectContaining({ area: "matrix_router", level: "error" }));
    expect((reported as Error).name).toBe("UpstashTimeoutError");
    expect((reported as Error).message).not.toContain("upstash unreachable");
  });

  it("refuses to route when INCR returns a non-integer position, never using it as a rail index", async () => {
    fake.incrInvalid = true;
    await expect(MatrixRouter.getNextProvider(NS, CTX, routes3to1)).rejects.toBeInstanceOf(MatrixRouterUnavailableError);
    const invalidReports = vi
      .mocked(reportPaymentFault)
      .mock.calls.filter(([, ctx]) => (ctx as { tags?: { path?: string } }).tags?.path === "counter_invalid");
    expect(invalidReports).toHaveLength(1);
  });

  it("returns the first rail with no Redis calls when Redis is not configured", async () => {
    fake.configured = false;
    const picks: string[] = [];
    for (let i = 0; i < 4; i++) picks.push(await MatrixRouter.getNextProvider(NS, CTX, routes3to1));
    expect(picks).toEqual(["paddle", "paddle", "paddle", "paddle"]);
    expect(vi.mocked(expanRedis.incr)).not.toHaveBeenCalled();
  });
});

describe("MatrixRouter Redis failure handling (fail closed on read, degraded on write)", () => {
  it("does not bypass an open circuit breaker when Redis read fails (rejects with MatrixRouterUnavailableError)", async () => {
    await MatrixRouter.markProviderDown(NS, CTX, "paddle");
    fake.getFail = true;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(MatrixRouter.getNextProvider(NS, CTX, routes3to1)).rejects.toBeInstanceOf(
        MatrixRouterUnavailableError,
      );
      expect(warn).toHaveBeenCalledTimes(1);
      const logged = String(warn.mock.calls[0]?.[0] ?? "");
      expect(logged).toContain("TypeError");
      expect(logged).toContain("degraded");
      expect(logged).not.toContain("secret-redis-cred");
      expect(logged).not.toContain("redis get failed");
      const readReports = vi
        .mocked(reportPaymentFault)
        .mock.calls.filter(([, ctx]) => (ctx as { tags?: { path?: string } }).tags?.path === "state_read_failed");
      expect(readReports).toHaveLength(1);
      const [reported, ctx] = readReports[0] ?? [];
      expect(ctx).toEqual(expect.objectContaining({ area: "matrix_router", level: "error" }));
      expect((reported as Error).name).toBe("TypeError");
      expect((reported as Error).message).not.toContain("secret-redis-cred");
    } finally {
      warn.mockRestore();
    }
  });

  it("rejects single-rail routing with MatrixRouterUnavailableError on malformed Redis breaker JSON", async () => {
    fake.store.set(`matrix:${NS}:${CTX}`, "{not-valid-json");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(
        MatrixRouter.getNextProvider(NS, CTX, [{ provider: "paddle", weight: 1 }]),
      ).rejects.toBeInstanceOf(MatrixRouterUnavailableError);
      expect(warn).toHaveBeenCalledTimes(1);
      const logged = String(warn.mock.calls[0]?.[0] ?? "");
      expect(logged).toContain("SyntaxError");
      expect(logged).toContain("degraded");
      expect(logged).not.toContain("{not-valid-json");
    } finally {
      warn.mockRestore();
    }
  });

  it("fails closed with MatrixRouterUnavailableError on a malformed per-provider down_until timestamp", async () => {
    for (const badTimestamp of ["not-a-timestamp", 12345, null]) {
      fake.store.set(
        `matrix:${NS}:${CTX}:down:paddle`,
        JSON.stringify({ down_until: badTimestamp, updated_at: "2026-11-17T12:00:00.000Z" }),
      );
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        await expect(MatrixRouter.getNextProvider(NS, CTX, routes3to1)).rejects.toBeInstanceOf(
          MatrixRouterUnavailableError,
        );
        expect(warn).toHaveBeenCalledTimes(1);
        const logged = String(warn.mock.calls[0]?.[0] ?? "");
        expect(logged).toContain("SyntaxError");
        expect(logged).toContain("degraded");
        expect(logged).not.toContain("not-a-timestamp");
      } finally {
        warn.mockRestore();
      }
    }
  });

  it("writes only the target provider key without reading Redis, preserving other providers even when reads fail", async () => {
    await MatrixRouter.markProviderDown(NS, CTX, "polar");
    vi.mocked(expanRedis.get).mockClear();
    fake.getFail = true;

    const res = await MatrixRouter.markProviderDown(NS, CTX, "paddle", 500);
    expect(res).toEqual({ status: "marked" });
    expect(vi.mocked(expanRedis.get)).not.toHaveBeenCalled();
    expect(vi.mocked(expanRedis.set)).toHaveBeenLastCalledWith(
      `matrix:${NS}:${CTX}:down:paddle`,
      expect.any(String),
      1,
    );

    fake.getFail = false;
    await expect(MatrixRouter.getNextProvider(NS, CTX, routes3to1)).rejects.toBeInstanceOf(MatrixRouterUnavailableError);
  });

  it("logs error name only and returns degraded when markProviderDown hits a Redis save failure", async () => {
    fake.setFail = true;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const res = await MatrixRouter.markProviderDown(NS, CTX, "paddle");
      expect(res).toEqual({ status: "degraded" });
      expect(warn).toHaveBeenCalledTimes(1);
      const logged = String(warn.mock.calls[0]?.[0] ?? "");
      expect(logged).toContain("RangeError");
      expect(logged).toContain("degraded");
      expect(logged).not.toContain("secret-redis-cred");
      const saveReports = vi
        .mocked(reportPaymentFault)
        .mock.calls.filter(([, ctx]) => (ctx as { tags?: { path?: string } }).tags?.path === "state_save_failed");
      expect(saveReports).toHaveLength(1);
      const [reported, ctx] = saveReports[0] ?? [];
      expect(ctx).toEqual(expect.objectContaining({ area: "matrix_router", level: "error" }));
      expect((reported as Error).name).toBe("RangeError");
      expect((reported as Error).message).not.toContain("secret-redis-cred");
    } finally {
      warn.mockRestore();
    }
  });

  it("returns degraded instead of throwing when the breaker expiry is out of the Date range (RangeError stays inside the handler)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      // now + MAX_SAFE_INTEGER ms is past the Date maximum, so toISOString() throws RangeError.
      const res = await MatrixRouter.markProviderDown(NS, CTX, "paddle", Number.MAX_SAFE_INTEGER);
      expect(res).toEqual({ status: "degraded" });
      expect(vi.mocked(expanRedis.set)).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0] ?? "")).toContain("RangeError");
    } finally {
      warn.mockRestore();
    }
  });
});

// Phase 1 single mode and the cascade tier: a route with weight 0 is the failover. It is picked only when every route with
// a positive weight is marked down. This is the rule the payment spec relies on (docs/specs/payment-routing-phase1.md, section 2).
describe("MatrixRouter cascade tier (weight-0 failover)", () => {
  const singleWithFallback: ProviderRoute[] = [
    { provider: "whop", weight: 100 },
    { provider: "paddle", weight: 0 },
  ];

  it("never picks the weight-0 fallback while the primary is healthy", async () => {
    const picks: string[] = [];
    for (let i = 0; i < 10; i++) picks.push(await MatrixRouter.getNextProvider(NS, CTX, singleWithFallback));
    expect(picks.every((p) => p === "whop")).toBe(true);
  });

  it("uses the fallback only once the primary is marked down", async () => {
    await MatrixRouter.markProviderDown(NS, CTX, "whop");
    const picks: string[] = [];
    for (let i = 0; i < 6; i++) picks.push(await MatrixRouter.getNextProvider(NS, CTX, singleWithFallback));
    expect(picks.every((p) => p === "paddle")).toBe(true);
  });

  it("returns the primary again after its down window passes (recovery)", async () => {
    await MatrixRouter.markProviderDown(NS, CTX, "whop", -1000);
    expect(await MatrixRouter.getNextProvider(NS, CTX, singleWithFallback)).toBe("whop");
  });

  it("throws MatrixRouterUnavailableError when the primary and the fallback are both down", async () => {
    await MatrixRouter.markProviderDown(NS, CTX, "whop");
    await MatrixRouter.markProviderDown(NS, CTX, "paddle");
    await expect(MatrixRouter.getNextProvider(NS, CTX, singleWithFallback)).rejects.toBeInstanceOf(MatrixRouterUnavailableError);
  });

  it("with no fallback route, a down primary is a 503, never a silent pick of another provider", async () => {
    await MatrixRouter.markProviderDown(NS, CTX, "whop");
    await expect(MatrixRouter.getNextProvider(NS, CTX, [{ provider: "whop", weight: 100 }])).rejects.toBeInstanceOf(
      MatrixRouterUnavailableError,
    );
  });
});

// The breaker with no Redis: it keeps no state, so it can never trip. That is reported as an error once per process (Sentry).
vi.mock("../../../../payments/src/fault_reporter.ts", () => ({ reportPaymentFault: vi.fn() }));

describe("MatrixRouter without Redis reports the breaker as off", () => {
  it("reports breaker_disabled_no_redis once, and the no-op answers an explicit breaker_off marker, never marked", async () => {
    fake.configured = false;
    vi.resetModules();
    const { MatrixRouter: Fresh } = await import("../matrix_router.ts");
    const { reportPaymentFault: report } = await import("../../../../payments/src/fault_reporter.ts");
    vi.mocked(report).mockClear();

    expect(await Fresh.markProviderDown(NS, CTX, "paddle")).toEqual({ status: "breaker_off" });
    await Fresh.markProviderDown(NS, CTX, "polar");
    const breakerReports = vi.mocked(report).mock.calls.filter(([, ctx]) => (ctx as { tags?: { path?: string } }).tags?.path === "breaker_disabled_no_redis");
    expect(breakerReports).toHaveLength(1);
    expect(breakerReports[0]?.[1]).toEqual(expect.objectContaining({ level: "error" }));
    fake.configured = true;
  });
});

// Production refuses to route without Redis, instead of running with no breaker. The runtime is read through
// isProductionDeployment (settings registry): VERCEL_ENV decides when set, otherwise NODE_ENV. Each test sets and restores both.
describe("MatrixRouter without Redis refuses unless the explicit no-op mode is \"true\" in a non-deployed runtime", () => {
  const savedVercelEnv = process.env.VERCEL_ENV;
  const savedNodeEnv = process.env.NODE_ENV;
  const savedNoopMode = process.env[MATRIX_ROUTER_ENV_VARS.unconfiguredNoop];

  function setRuntime(vercelEnv: string | undefined, nodeEnv: string): void {
    if (vercelEnv === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = vercelEnv;
    process.env.NODE_ENV = nodeEnv;
  }

  function refusedReports(): unknown[][] {
    return vi
      .mocked(reportPaymentFault)
      .mock.calls.filter(([, ctx]) => (ctx as { tags?: { path?: string } }).tags?.path === "refused_no_redis");
  }

  beforeEach(() => {
    fake.configured = false;
    // A deployed environment sets its own mode value. "false" is the fail-closed value every deployed environment must set.
    process.env[MATRIX_ROUTER_ENV_VARS.unconfiguredNoop] = "false";
  });

  afterEach(() => {
    if (savedVercelEnv === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = savedVercelEnv;
    if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = savedNodeEnv;
    if (savedNoopMode === undefined) delete process.env[MATRIX_ROUTER_ENV_VARS.unconfiguredNoop];
    else process.env[MATRIX_ROUTER_ENV_VARS.unconfiguredNoop] = savedNoopMode;
    fake.configured = true;
  });

  it("production + no Redis: getNextProvider throws MatrixRouterUnavailableError for a single rail and for many rails, and reports each refusal", async () => {
    setRuntime("production", "production");
    await expect(MatrixRouter.getNextProvider(NS, CTX, [{ provider: "paddle", weight: 1 }])).rejects.toBeInstanceOf(
      MatrixRouterUnavailableError,
    );
    await expect(MatrixRouter.getNextProvider(NS, CTX, routes3to1)).rejects.toBeInstanceOf(MatrixRouterUnavailableError);
    expect(vi.mocked(expanRedis.incr)).not.toHaveBeenCalled();
    const reports = refusedReports();
    expect(reports).toHaveLength(2);
    expect(reports[0]?.[1]).toEqual(
      expect.objectContaining({ area: "matrix_router", level: "error", tags: { path: "refused_no_redis", operation: "loadDownState" } }),
    );
  });

  it("production + no Redis: markProviderDown throws MatrixRouterUnavailableError and reports, so a failed breaker mark is never a silent no-op", async () => {
    setRuntime("production", "production");
    await expect(MatrixRouter.markProviderDown(NS, CTX, "paddle")).rejects.toBeInstanceOf(MatrixRouterUnavailableError);
    expect(vi.mocked(expanRedis.set)).not.toHaveBeenCalled();
    const reports = refusedReports();
    expect(reports).toHaveLength(1);
    expect(reports[0]?.[1]).toEqual(expect.objectContaining({ tags: { path: "refused_no_redis", operation: "markProviderDown" } }));
  });

  it("production declared by NODE_ENV alone (no VERCEL_ENV) also refuses", async () => {
    setRuntime(undefined, "production");
    await expect(MatrixRouter.getNextProvider(NS, CTX, routes3to1)).rejects.toBeInstanceOf(MatrixRouterUnavailableError);
  });

  it("preview + no Redis refuses: a preview is a deployed environment and fails closed like production", async () => {
    setRuntime("preview", "production");
    await expect(MatrixRouter.markProviderDown(NS, CTX, "paddle")).rejects.toBeInstanceOf(MatrixRouterUnavailableError);
    await expect(MatrixRouter.getNextProvider(NS, CTX, routes3to1)).rejects.toBeInstanceOf(MatrixRouterUnavailableError);
    expect(refusedReports().length).toBeGreaterThan(0);
  });

  it("a deployed runtime with no Redis and mode \"true\" is a configuration fault, not a no-op", async () => {
    setRuntime("production", "production");
    process.env[MATRIX_ROUTER_ENV_VARS.unconfiguredNoop] = "true";
    await expect(MatrixRouter.getNextProvider(NS, CTX, routes3to1)).rejects.toBeInstanceOf(MatrixRouterUnavailableError);
    expect(refusedReports()).toHaveLength(0);
    expect(vi.mocked(reportPaymentFault).mock.calls.some(([, ctx]) => (ctx as { tags?: { path?: string } }).tags?.path === "matrix_router_noop_deployed")).toBe(true);
  });

  it("a missing mode refuses even when Redis is configured, and reports the missing setting", async () => {
    setRuntime("production", "production");
    fake.configured = true;
    delete process.env[MATRIX_ROUTER_ENV_VARS.unconfiguredNoop];
    await expect(MatrixRouter.getNextProvider(NS, CTX, routes3to1)).rejects.toBeInstanceOf(MatrixRouterUnavailableError);
    expect(vi.mocked(reportPaymentFault).mock.calls.some(([, ctx]) => (ctx as { tags?: { path?: string } }).tags?.path === "matrix_router_mode_missing")).toBe(true);
  });

  it("development + no Redis keeps the reported no-op when the mode is \"true\"", async () => {
    setRuntime("development", "development");
    process.env[MATRIX_ROUTER_ENV_VARS.unconfiguredNoop] = "true";
    await expect(MatrixRouter.getNextProvider(NS, CTX, routes3to1)).resolves.toBe("paddle");
    expect(refusedReports()).toHaveLength(0);
  });

  it("a non-deployed runtime with no Redis and mode \"false\" refuses: the no-op needs the explicit \"true\"", async () => {
    setRuntime(undefined, "test");
    process.env[MATRIX_ROUTER_ENV_VARS.unconfiguredNoop] = "false";
    await expect(MatrixRouter.getNextProvider(NS, CTX, routes3to1)).rejects.toBeInstanceOf(MatrixRouterUnavailableError);
    await expect(MatrixRouter.markProviderDown(NS, CTX, "paddle")).rejects.toBeInstanceOf(MatrixRouterUnavailableError);
  });

  it("production with Redis configured routes normally: the refusal is only for a missing Redis", async () => {
    setRuntime("production", "production");
    fake.configured = true;
    await expect(MatrixRouter.getNextProvider(NS, CTX, routes3to1)).resolves.toBe("paddle");
    expect(refusedReports()).toHaveLength(0);
  });
});

// F5: the error carries the cause of the refusal, so checkout can tell an outage of the store from a rail that is down.
describe("MatrixRouterUnavailableError carries the cause of each refusal", () => {
  const savedVercelEnv = process.env.VERCEL_ENV;
  const savedNodeEnv = process.env.NODE_ENV;
  const savedNoopMode = process.env[MATRIX_ROUTER_ENV_VARS.unconfiguredNoop];

  async function causeOf(attempt: Promise<unknown>): Promise<string> {
    try {
      await attempt;
    } catch (err) {
      expect(err).toBeInstanceOf(MatrixRouterUnavailableError);
      return (err as MatrixRouterUnavailableError).cause;
    }
    throw new Error("expected MatrixRouterUnavailableError, but the attempt resolved");
  }

  beforeEach(() => {
    fake.configured = true;
    fake.store.clear();
  });

  afterEach(() => {
    if (savedVercelEnv === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = savedVercelEnv;
    if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = savedNodeEnv;
    if (savedNoopMode === undefined) delete process.env[MATRIX_ROUTER_ENV_VARS.unconfiguredNoop];
    else process.env[MATRIX_ROUTER_ENV_VARS.unconfiguredNoop] = savedNoopMode;
    fake.configured = true;
  });

  it("all_rails_down when every rail is marked down", async () => {
    await MatrixRouter.markProviderDown(NS, CTX, "paddle");
    await MatrixRouter.markProviderDown(NS, CTX, "polar");
    expect(await causeOf(MatrixRouter.getNextProvider(NS, CTX, routes3to1))).toBe("all_rails_down");
  });

  it("redis_unreachable when the breaker state cannot be read", async () => {
    fake.getFail = true;
    expect(await causeOf(MatrixRouter.getNextProvider(NS, CTX, routes3to1))).toBe("redis_unreachable");
  });

  it("state_invalid when the stored breaker state is malformed", async () => {
    fake.store.set(`matrix:${NS}:${CTX}`, "null");
    expect(await causeOf(MatrixRouter.getNextProvider(NS, CTX, routes3to1))).toBe("state_invalid");
  });

  it("counter_unreadable when the round-robin counter cannot be incremented", async () => {
    fake.incrFail = true;
    expect(await causeOf(MatrixRouter.getNextProvider(NS, CTX, routes3to1))).toBe("counter_unreadable");
  });

  it("counter_invalid when the counter returns a value that is not a positive integer", async () => {
    fake.incrInvalid = true;
    expect(await causeOf(MatrixRouter.getNextProvider(NS, CTX, routes3to1))).toBe("counter_invalid");
  });

  it("redis_unconfigured in a deployed runtime with the explicit \"false\" mode and no Redis", async () => {
    fake.configured = false;
    process.env.VERCEL_ENV = "production";
    process.env.NODE_ENV = "production";
    process.env[MATRIX_ROUTER_ENV_VARS.unconfiguredNoop] = "false";
    expect(await causeOf(MatrixRouter.getNextProvider(NS, CTX, routes3to1))).toBe("redis_unconfigured");
  });

  it("config_missing when the mode is not set, even with Redis configured", async () => {
    delete process.env[MATRIX_ROUTER_ENV_VARS.unconfiguredNoop];
    expect(await causeOf(MatrixRouter.getNextProvider(NS, CTX, routes3to1))).toBe("config_missing");
  });
});

// Fixed text per cause: a log line or a Sentry grouping never depends on a message that was rephrased elsewhere.
describe("MatrixRouterUnavailableError has a fixed message per refusal", () => {
  it.each([
    ["all_rails_down", "MatrixRouter: routing unavailable (all_rails_down) for payments/product_1"],
    ["redis_unreachable", "MatrixRouter: routing unavailable (redis_unreachable) for payments/product_1"],
    ["config_missing", "MatrixRouter: routing unavailable (config_missing) for payments/product_1"],
  ] as const)("%s carries the exact message and the cause", (cause, message) => {
    const err = new MatrixRouterUnavailableError("payments", "product_1", cause);
    expect(err.message).toBe(message);
    expect(err.cause).toBe(cause);
    expect(err.name).toBe("MatrixRouterUnavailableError");
    expect(err.code).toBe("MATRIX_ROUTER_UNAVAILABLE");
  });
});

// Decision 1 (fail closed on deployed runtimes) and Decision 2 (c, d): the no-op is refused on every deployed runtime whatever the
// setting says, the refusal cause tells a setting fault (config_missing) from a missing Redis (redis_unconfigured), and the
// breaker-off report says the breaker is off.
describe("MatrixRouter fail-closed refinements: deployed runtimes and the breaker-off report", () => {
  const savedVercelEnv = process.env.VERCEL_ENV;
  const savedNodeEnv = process.env.NODE_ENV;
  const savedNoopMode = process.env[MATRIX_ROUTER_ENV_VARS.unconfiguredNoop];

  function setRuntime(vercelEnv: string | undefined, nodeEnv: string): void {
    if (vercelEnv === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = vercelEnv;
    process.env.NODE_ENV = nodeEnv;
  }

  async function refusalCause(attempt: Promise<unknown>): Promise<string> {
    try {
      await attempt;
    } catch (err) {
      expect(err).toBeInstanceOf(MatrixRouterUnavailableError);
      return (err as MatrixRouterUnavailableError).cause;
    }
    throw new Error("expected MatrixRouterUnavailableError, but the attempt resolved");
  }

  beforeEach(() => {
    fake.configured = false;
    fake.store.clear();
    vi.mocked(reportPaymentFault).mockClear();
  });

  afterEach(() => {
    if (savedVercelEnv === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = savedVercelEnv;
    if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = savedNodeEnv;
    if (savedNoopMode === undefined) delete process.env[MATRIX_ROUTER_ENV_VARS.unconfiguredNoop];
    else process.env[MATRIX_ROUTER_ENV_VARS.unconfiguredNoop] = savedNoopMode;
    fake.configured = true;
  });

  it.each([
    ["Vercel preview", "preview", "production"],
    ["Vercel production", "production", "production"],
    ["NODE_ENV production with no VERCEL_ENV", undefined, "production"],
  ])("%s with no Redis and mode \"true\" is refused with config_missing, never the no-op", async (_label, vercelEnv, nodeEnv) => {
    setRuntime(vercelEnv, nodeEnv);
    process.env[MATRIX_ROUTER_ENV_VARS.unconfiguredNoop] = "true";
    expect(await refusalCause(MatrixRouter.getNextProvider(NS, CTX, routes3to1))).toBe("config_missing");
    expect(await refusalCause(MatrixRouter.markProviderDown(NS, CTX, "paddle"))).toBe("config_missing");
    expect(vi.mocked(expanRedis.set)).not.toHaveBeenCalled();
  });

  it.each([
    ["Vercel preview", "preview", "production"],
    ["Vercel production", "production", "production"],
  ])("%s with no Redis and mode \"false\" is refused with redis_unconfigured", async (_label, vercelEnv, nodeEnv) => {
    setRuntime(vercelEnv, nodeEnv);
    process.env[MATRIX_ROUTER_ENV_VARS.unconfiguredNoop] = "false";
    expect(await refusalCause(MatrixRouter.getNextProvider(NS, CTX, routes3to1))).toBe("redis_unconfigured");
  });

  it("a deployed runtime with no Redis and no mode is config_missing, a setting fault distinct from redis_unconfigured", async () => {
    setRuntime("production", "production");
    delete process.env[MATRIX_ROUTER_ENV_VARS.unconfiguredNoop];
    expect(await refusalCause(MatrixRouter.getNextProvider(NS, CTX, routes3to1))).toBe("config_missing");
  });

  it("the breaker-off report says the breaker is off and never claims Redis is unconfigured", async () => {
    setRuntime(undefined, "test");
    process.env[MATRIX_ROUTER_ENV_VARS.unconfiguredNoop] = "true";
    vi.resetModules();
    const { MatrixRouter: Fresh } = await import("../matrix_router.ts");
    const { reportPaymentFault: report } = await import("../../../../payments/src/fault_reporter.ts");
    vi.mocked(report).mockClear();

    expect(await Fresh.markProviderDown(NS, CTX, "paddle")).toEqual({ status: "breaker_off" });
    const offReports = vi
      .mocked(report)
      .mock.calls.filter(([, ctx]) => (ctx as { tags?: { path?: string } }).tags?.path === "breaker_disabled_no_redis");
    expect(offReports).toHaveLength(1);
    const [reported, ctx] = offReports[0];
    expect((reported as Error).message).toContain("provider breaker is off");
    expect((reported as Error).message).not.toContain("Redis");
    expect(ctx).toEqual(expect.objectContaining({ area: "matrix_router", level: "error" }));
  });
});
