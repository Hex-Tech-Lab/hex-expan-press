// PR 136: a legacy breaker value that is valid JSON but malformed must not fail open. It throws into the degraded handler,
// which answers MatrixRouterUnavailableError (503), instead of re-enabling a rail that is marked down.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MatrixRouter } from "../matrix_router.ts";
import { MatrixRouterUnavailableError } from "../matrix_router_errors.ts";
import { reportPaymentFault } from "../../../../payments/src/fault_reporter.ts";

vi.mock("../../../../payments/src/fault_reporter.ts", () => ({ reportPaymentFault: vi.fn() }));

const fake = vi.hoisted(() => ({ store: new Map<string, string>() }));

vi.mock("../../redis/redis.client.ts", () => ({
  isRedisRestConfigured: () => true,
  expanRedis: {
    get: vi.fn(async (key: string) => fake.store.get(key) ?? null),
    set: vi.fn(async (key: string, value: string | number) => {
      fake.store.set(key, String(value));
      return "OK";
    }),
    incr: vi.fn(async (key: string) => {
      const next = (Number(fake.store.get(key)) || 0) + 1;
      fake.store.set(key, String(next));
      return next;
    }),
  },
}));

const ROUTES = [
  { provider: "paddle", weight: 1 },
  { provider: "creem", weight: 1 },
] as never;
const LEGACY_KEY = "matrix:checkout:ctx-1";
const FUTURE = new Date(Date.now() + 60 * 60 * 1000).toISOString();
const PAST = new Date(Date.now() - 60 * 60 * 1000).toISOString();

describe("MatrixRouter legacy breaker state is validated, not trusted", () => {
  beforeEach(() => {
    fake.store.clear();
  });

  it.each([
    ["the document is null", "null"],
    ["the document is an array", "[]"],
    ["the down map is a string", JSON.stringify({ down: "paddle" })],
    ["the down map is an array", JSON.stringify({ down: [FUTURE] })],
    ["a down timestamp is not a date", JSON.stringify({ down: { paddle: "not-a-date" } })],
    ["a down timestamp is a number", JSON.stringify({ down: { paddle: 12345 } })],
    ["one entry is invalid next to a valid one", JSON.stringify({ down: { paddle: FUTURE, creem: "garbage" } })],
    ["the document is a number", "42"],
    ["the document is a boolean", "true"],
    ["the document is a JSON string", JSON.stringify("paddle")],
    ["the document is zero", "0"],
    ["the document is truncated JSON", "{\"down\": {\"paddle\": "],
  ])("throws into the degraded handler when %s", async (_label, raw) => {
    fake.store.set(LEGACY_KEY, raw);
    await expect(MatrixRouter.getNextProvider("checkout", "ctx-1", ROUTES)).rejects.toBeInstanceOf(MatrixRouterUnavailableError);
  });

  it("keeps a rail marked down by a valid legacy breaker out of rotation", async () => {
    fake.store.set(LEGACY_KEY, JSON.stringify({ down: { paddle: FUTURE }, updated_at: new Date().toISOString() }));
    for (let i = 0; i < 3; i++) {
      await expect(MatrixRouter.getNextProvider("checkout", "ctx-1", ROUTES)).resolves.toBe("creem");
    }
  });

  it("ignores an expired legacy entry in a valid document", async () => {
    fake.store.set(LEGACY_KEY, JSON.stringify({ down: { paddle: PAST }, updated_at: new Date().toISOString() }));
    const seen = new Set<string>();
    for (let i = 0; i < 4; i++) seen.add(await MatrixRouter.getNextProvider("checkout", "ctx-1", ROUTES));
    expect([...seen].sort()).toEqual(["creem", "paddle"]);
  });
});

describe("MatrixRouter legacy breaker state: the malformed-JSON path is reported to Sentry", () => {
  beforeEach(() => {
    fake.store.clear();
    vi.mocked(reportPaymentFault).mockClear();
  });

  it("reports a SyntaxError by name with a fixed message, never the raw stored value, and refuses with state_invalid", async () => {
    const raw = '{"down": {"paddle": "RAW-SECRET-PAYLOAD';
    fake.store.set(LEGACY_KEY, raw);
    const attempt = MatrixRouter.getNextProvider("checkout", "ctx-1", ROUTES);
    await expect(attempt).rejects.toBeInstanceOf(MatrixRouterUnavailableError);
    await expect(attempt).rejects.toMatchObject({ cause: "state_invalid" });

    const reports = vi.mocked(reportPaymentFault).mock.calls.filter(([, ctx]) => (ctx as { tags?: { path?: string } }).tags?.path === "state_read_failed");
    expect(reports).toHaveLength(1);
    const [reported, ctx] = reports[0];
    expect(ctx).toEqual({ area: "matrix_router", level: "error", tags: { path: "state_read_failed" } });
    expect((reported as Error).name).toBe("SyntaxError");
    expect((reported as Error).message).toBe("routing state read failed");
    expect(JSON.stringify(reported)).not.toContain("RAW-SECRET-PAYLOAD");
  });
});

describe("MatrixRouter malformed breaker state: each shape reports its own Sentry reason tag", () => {
  const PROVIDER_KEY = "matrix:checkout:ctx-1:down:paddle";

  beforeEach(() => {
    fake.store.clear();
    vi.mocked(reportPaymentFault).mockClear();
  });

  it.each([
    ["legacy JSON does not parse", LEGACY_KEY, '{"down": {"paddle": "RAW-SECRET-PAYLOAD', "state_read_failed", "SyntaxError"],
    ["legacy document is a JSON string", LEGACY_KEY, JSON.stringify("RAW-SECRET-PAYLOAD"), "state_invalid_legacy_document", "SyntaxError"],
    ["legacy down map is a string", LEGACY_KEY, JSON.stringify({ down: "RAW-SECRET-PAYLOAD" }), "state_invalid_legacy_down_map", "SyntaxError"],
    ["legacy down timestamp is not a date", LEGACY_KEY, JSON.stringify({ down: { paddle: "RAW-SECRET-PAYLOAD" } }), "state_invalid_legacy_timestamp", "SyntaxError"],
    ["provider value does not parse", PROVIDER_KEY, "{RAW-SECRET-PAYLOAD", "state_invalid_provider_json", "SyntaxError"],
    ["provider document is a number", PROVIDER_KEY, "42", "state_invalid_provider_document", "SyntaxError"],
    ["provider down_until is not a date", PROVIDER_KEY, JSON.stringify({ down_until: "RAW-SECRET-PAYLOAD" }), "state_invalid_provider_timestamp", "SyntaxError"],
  ])("%s: refuses with state_invalid and the exact reason tag %s", async (_label, key, raw, reason, name) => {
    fake.store.set(key, raw);
    const attempt = MatrixRouter.getNextProvider("checkout", "ctx-1", ROUTES);
    await expect(attempt).rejects.toMatchObject({ cause: "state_invalid" });

    const reports = vi.mocked(reportPaymentFault).mock.calls.filter(([, ctx]) => (ctx as { tags?: { path?: string } }).tags?.path === reason);
    expect(reports).toHaveLength(1);
    const [reported, ctx] = reports[0];
    expect(ctx).toEqual({ area: "matrix_router", level: "error", tags: { path: reason } });
    expect((reported as Error).name).toBe(name);
    expect(JSON.stringify(reported)).not.toContain("RAW-SECRET-PAYLOAD");
  });

  it("an empty legacy value is a stored value, not an absent mark: it is refused as state_invalid", async () => {
    fake.store.set(LEGACY_KEY, "");
    await expect(MatrixRouter.getNextProvider("checkout", "ctx-1", ROUTES)).rejects.toMatchObject({ cause: "state_invalid" });
    const reports = vi.mocked(reportPaymentFault).mock.calls.filter(([, ctx]) => (ctx as { tags?: { path?: string } }).tags?.path === "state_read_failed");
    expect(reports).toHaveLength(1);
  });

  it("an empty per-provider value is a stored value, not an absent mark: it is refused as state_invalid", async () => {
    fake.store.set(PROVIDER_KEY, "");
    await expect(MatrixRouter.getNextProvider("checkout", "ctx-1", ROUTES)).rejects.toMatchObject({ cause: "state_invalid" });
    const reports = vi.mocked(reportPaymentFault).mock.calls.filter(([, ctx]) => (ctx as { tags?: { path?: string } }).tags?.path === "state_invalid_provider_json");
    expect(reports).toHaveLength(1);
  });
});
