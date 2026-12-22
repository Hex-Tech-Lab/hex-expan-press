// C4 in docs/specs/whop-webhook-connector.md: a validly signed Whop sale, posted to the real per-provider route, is
// verified by the Whop secret and recorded (orders write and lock). Delivery (email and download links) is stubbed: it is
// tested on its own, and this test pins the webhook path up to the recorded sale.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Webhook } from "standardwebhooks";
import { mkdirSync, rmSync } from "node:fs";
import type { NextRequest } from "next/server";

const SECRET = "fixture-whop-route-e2e-secret-unit-only";
const MSG_ID = "msg_whop_route_e2e_1";

// A query builder: every filter returns the builder, and a terminal call or await resolves to an empty result.
function emptyQuery(result: { data: unknown; error: null } = { data: null, error: null }): unknown {
  const q: unknown = new Proxy(
    {},
    {
      get: (_target, prop) => {
        if (prop === "then") return (resolve: (v: unknown) => unknown) => Promise.resolve(result).then(resolve);
        if (prop === "maybeSingle" || prop === "single") return async () => result;
        return () => q;
      },
    },
  );
  return q;
}

const supa = vi.hoisted(() => ({ writes: [] as Array<{ table: string; row: unknown }> }));
vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    from: (table: string) => ({
      insert: (row: unknown) => {
        supa.writes.push({ table, row });
        const res = Promise.resolve({ error: null });
        return Object.assign(res, { abortSignal: () => res });
      },
      update: (row: unknown) => {
        supa.writes.push({ table, row });
        return emptyQuery();
      },
      upsert: (row: unknown) => {
        supa.writes.push({ table, row });
        const res = Promise.resolve({ error: null });
        return Object.assign(res, { abortSignal: () => res });
      },
      // Any read chain (eq, abortSignal, order, limit, ...) resolves to an empty result, as a fresh database would.
      // The sale's product alias resolves to this sandbox product row (the same mode as the Whop sandbox rail).
      select: () => emptyQuery({ data: TABLE_ROWS[table] ?? null, error: null }),
    }),
  }),
}));

const lockValues = vi.hoisted(() => new Map<string, string>());
const setnx = vi.fn<(...args: unknown[]) => Promise<number>>();
vi.mock("../../../../../../src/infrastructure/redis/redis.client.ts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  expanRedis: {
    set: vi.fn(async () => "OK"),
    // Stores the owner token as Redis SET NX does, so the lock's ownership check reads back the same value.
    setnx: async (key: string, value: string) => {
      const ok = await setnx(key, value);
      if (ok) lockValues.set(key, value);
      return ok;
    },
    compareAndDel: vi.fn(async () => 1),
    del: vi.fn(() => Promise.resolve(1)),
    incr: vi.fn(async () => 1),
    expire: vi.fn(async () => 1),
    get: vi.fn(async (key: string) => lockValues.get(key)),
  },
}));

// The Whop SDK client is not used on a USD sale (no quote lookup), but it must not reach the network.
vi.mock("@whop/sdk", () => ({
  WhopClient: class {
    paymentQuotes = { retrieve: vi.fn() };
  },
}));

// Delivery (product lookup, download links, email) is out of this test's scope. The stub records that it was reached.
const delivery = vi.hoisted(() => ({ calls: 0 }));
vi.mock("../../../../../../payments/src/delivery.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../../../payments/src/delivery.ts")>();
  return {
    ...actual,
    deliverSaleForWebhook: async () => {
      delivery.calls += 1;
      return { delivered: true };
    },
    saleDeliveryConfirmed: async () => true,
  };
});

const salesDir = vi.hoisted(() => `/tmp/whop-route-e2e-${Date.now()}-${globalThis.crypto.randomUUID()}`);
const salesPath = vi.hoisted(() => `${salesDir}/sales.jsonl`);

// Inline defaults and a temp ledger, so the result does not depend on a local data/settings/providers.json.
vi.mock("../../../../../../payments/src/settings_registry.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../../../payments/src/settings_registry")>();
  const defaults = actual.DEFAULT_PAYMENT_PROVIDERS as Record<string, unknown>;
  return {
    ...actual,
    PAYMENT_PROVIDERS: defaults,
    paymentProviderSetting: (name: string) => defaults[name] as ReturnType<typeof actual.paymentProviderSetting>,
    // The launch switch read from the same inline defaults, so the endpoint is enabled as in production.
    isEnabledPaymentProvider: (name: string) => Boolean((defaults[name] as { enabled?: boolean } | undefined)?.enabled),
    GLOBAL: { ...actual.GLOBAL, paths: { ...actual.GLOBAL.paths, sales_ledger: salesPath } },
  };
});

import { POST as routePost } from "../[route]/route";

type RouteRequest = Parameters<typeof routePost>[0];
const postWhop = (req: RouteRequest) => routePost(req, { params: Promise.resolve({ route: "whop" }) });
const asNextRequest = (req: Request): NextRequest => req as unknown as NextRequest;

// Rows a configured creator and product have: the product alias, the creator's id, and the agreed split.
const WHOP_PRODUCT_ROW = {
  id: "00000000-0000-4000-8000-0000000000a1",
  store_product_id: "prod_route_e2e_001",
  currency: "USD",
  provider: "whop",
  checkout_mode: "sandbox",
  creators: { handle: "route-e2e-creator" },
};

const TABLE_ROWS: Record<string, unknown> = {
  products: WHOP_PRODUCT_ROW,
  creators: { id: "00000000-0000-4000-8000-0000000000c1" },
  creator_terms: { creator_split_pct: "70.00", effective_from: "2026-01-01T00:00:00.000Z" },
};

const usd = (amount: string) => ({ amount, currency: "usd", decimals: 2, display_decimals: 2 });
const SALE = {
  type: "payment.succeeded",
  data: {
    id: "pay_route_e2e_001",
    subtotal: usd("9.00"),
    tax_amount: usd("1.26"),
    tax_behavior: "exclusive",
    total: usd("10.26"),
    usd_total: usd("10.26"),
    presentment_total: usd("10.26"),
    presentment_tax_amount: usd("1.26"),
    customer_email: "buyer@example.com",
    product_id: "prod_route_e2e_001",
    paid_at: "2026-12-03T14:34:30.076Z",
    billing_address: { country: "US", city: "Austin", postal_code: "73301", state: "TX", line1: "1 Test St", line2: null, name: "Test Buyer" },
  },
};

function signed(payload: unknown, secret: string) {
  const raw = JSON.stringify(payload);
  const ts = Math.floor(Date.now() / 1000);
  const sig = new Webhook(Buffer.from(secret, "utf8").toString("base64")).sign(MSG_ID, new Date(ts * 1000), raw);
  return {
    raw,
    headers: { "webhook-id": MSG_ID, "webhook-timestamp": String(ts), "webhook-signature": sig, "content-type": "application/json" },
  };
}

describe("C4: a validly signed Whop sale through the real route is recorded", () => {
  beforeEach(() => {
    supa.writes = [];
    delivery.calls = 0;
    lockValues.clear();
    setnx.mockReset();
    setnx.mockResolvedValue(1);
    mkdirSync(salesDir, { recursive: true });
    // Sandbox booking needs the explicit switch S2 and the I1 identity match (docs/specs/payment-environment-switches.md).
    vi.stubEnv("PAYMENTS_SANDBOX_CHECKOUT_ENABLED", "true");
    vi.stubEnv("PAYMENTS_SANDBOX_DATABASE_REF", "unitwhop");
    vi.stubEnv("SUPABASE_URL", "https://unitwhop.supabase.co");
    vi.stubEnv("SUPABASE_SECRET_KEY", "unit-test-key");
    vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://unit.test.redis.example");
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "unit-test-token");
    vi.stubEnv("WHOP_SANDBOX_WEBHOOK_SECRET", SECRET);
    vi.stubEnv("WHOP_SANDBOX_API_KEY", "whop_test_sandbox_api_key_placeholder");
  });

  afterEach(() => {
    rmSync(salesDir, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it("answers 200, writes one whop order, and runs delivery once", async () => {
    const { raw, headers } = signed(SALE, SECRET);
    const res = await postWhop(asNextRequest(new Request("https://pay.expanpress.com/api/billing/webhook/whop", { method: "POST", headers, body: raw })));
    expect(res.status).toBe(200);
    // The sale row itself, not the fence update that precedes it.
    const saleRow = supa.writes.find((w) => w.table === "orders" && (w.row as { sale_id?: string }).sale_id === "pay_route_e2e_001");
    expect(saleRow?.row).toMatchObject({ provider: "whop", sale_id: "pay_route_e2e_001" });
    expect(delivery.calls).toBe(1);
  });

  it("refuses the same sale signed with another secret, with no order write and no delivery", async () => {
    const { raw, headers } = signed(SALE, "fixture-some-other-secret-unit-only");
    const res = await postWhop(asNextRequest(new Request("https://pay.expanpress.com/api/billing/webhook/whop", { method: "POST", headers, body: raw })));
    expect(res.status).toBe(401);
    expect(supa.writes.filter((w) => w.table === "orders")).toHaveLength(0);
    expect(delivery.calls).toBe(0);
  });

  it("refuses a body changed after signing, with no order write and no delivery", async () => {
    const { raw, headers } = signed(SALE, SECRET);
    const tampered = raw.replace("pay_route_e2e_001", "pay_route_e2e_002");
    expect(tampered).not.toBe(raw);
    const res = await postWhop(asNextRequest(new Request("https://pay.expanpress.com/api/billing/webhook/whop", { method: "POST", headers, body: tampered })));
    expect(res.status).toBe(401);
    expect(supa.writes.filter((w) => w.table === "orders")).toHaveLength(0);
    expect(delivery.calls).toBe(0);
  });
});
