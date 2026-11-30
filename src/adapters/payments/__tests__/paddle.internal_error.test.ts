// Paddle parse classification: an internal fault is a retryable 500, not a terminal 400 (Paddle never retries a 4xx).
// A body that is not JSON stays a 400. Mirrors the Polar adapter's classification.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import crypto from "node:crypto";

const fault = vi.hoisted(() => ({ on: false }));
vi.mock("../../../../payments/src/provider.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../payments/src/provider.ts")>();
  return {
    ...actual,
    cleanAttributionId: (value: unknown) => {
      if (fault.on) throw new Error("injected internal fault");
      return actual.cleanAttributionId(value);
    },
  };
});

import { PaddleAdapter } from "../paddle.adapter.ts";

const SECRET = crypto.randomBytes(16).toString("hex");
const signed = (body: string): string => {
  const ts = Math.floor(Date.now() / 1000).toString();
  return `ts=${ts};h1=${crypto.createHmac("sha256", Buffer.from(SECRET, "utf8")).update(`${ts}:${body}`, "utf8").digest("hex")}`;
};
const validBody = JSON.stringify({
  event_type: "transaction.completed",
  data: {
    id: "txn_internal_0001",
    currency_code: "USD",
    details: { totals: { total: "1000" } },
    items: [{ price: { id: "pri_test_basic" } }],
    custom_data: { product_id: "test_product_basic", email: "buyer@example.com" },
    changed_at: new Date().toISOString(),
  },
});
const parse = (body: string) => new PaddleAdapter().parseAndValidateWebhook({ "paddle-signature": signed(body) }, body);

describe("PaddleAdapter: internal fault versus malformed body", () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    fault.on = false;
    vi.stubEnv("PADDLE_WEBHOOK_SECRET", SECRET);
    vi.stubEnv("PADDLE_ENVIRONMENT", "sandbox");
    vi.stubEnv("PADDLE_PRICE_MAP", JSON.stringify({ pri_test_basic: "test_product_basic" }));
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    fault.on = false;
    vi.unstubAllEnvs();
    errorSpy.mockRestore();
  });

  it("control: the same signed body parses when no fault is injected", async () => {
    const res = await parse(validBody);
    expect(res.isValid).toBe(true);
  });

  it("an internal fault during parsing is a retryable 500, logged, not a terminal 400", async () => {
    fault.on = true;
    const res = await parse(validBody);
    expect(res.isValid).toBe(false);
    expect(res).toMatchObject({ httpStatus: 500, error: "Internal Paddle adapter error" });
    const logged = errorSpy.mock.calls.find((c: unknown[]) => /internal error while parsing/.test(String(c[0])));
    expect(logged).toBeDefined();
    // Error name only: the logged argument must not be the error object (its message can carry buyer data).
    expect(logged![1]).toBe("Error");
  });

  // A shape failure (currency_code is not three characters) throws a ZodError, which is a permanent 400, not a 500:
  // a 500 would make Paddle retry a bad payload forever.
  it("a shape failure (ZodError) is a permanent 400, not an internal 500", async () => {
    const badShape = JSON.stringify({
      event_type: "transaction.completed",
      data: { id: "txn_internal_0002", currency_code: "US", details: { totals: { total: "1000" } }, items: [{ price: { id: "pri_test_basic" } }], custom_data: {}, changed_at: new Date().toISOString() },
    });
    const res = await parse(badShape);
    expect(res.isValid).toBe(false);
    expect(res).toMatchObject({ httpStatus: 400 });
    expect(String((res as { error?: unknown }).error)).toMatch(/^Schema validation failed: /);
    expect(errorSpy.mock.calls.some((c: unknown[]) => /internal error while parsing/.test(String(c[0])))).toBe(false);
  });

  it("a body that is not JSON stays a permanent 400 (malformed, will not fix itself)", async () => {
    const res = await parse("{not json");
    expect(res.isValid).toBe(false);
    expect(res).toMatchObject({ httpStatus: 400, error: "Schema validation failed: body is not valid JSON" });
  });
});
