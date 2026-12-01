// Route-level proof of the Polar environment split. Each Polar endpoint verifies only its own environment's secret, and
// the shared route never verifies Polar and reports any Polar delivery that reaches it. Polar is switched on for these
// tests (it ships switched off). Signature failures and unpaid orders return before any database access, so no Supabase
// or ledger is touched. Sentry is mocked so the report can be asserted.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { NextRequest } from "next/server";

const sentry = vi.hoisted(() => ({ captureMessage: vi.fn(), captureException: vi.fn() }));
vi.mock("@sentry/nextjs", () => sentry);

// Sale path stubs: the ledger, delivery and lock are replaced, so a booked sale writes nothing. The product lookup returns one
// live and one sandbox product, so the mode gate is real.
const sale = vi.hoisted(() => ({
  persistSale: vi.fn(async (record: Record<string, unknown>) => record),
  deliverSaleForWebhook: vi.fn(async () => undefined),
}));
vi.mock("../../../../../../payments/src/ledger", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../../../../../../payments/src/ledger")>();
  return {
    ...orig,
    persistSale: sale.persistSale,
    mirrorToLocalLedger: async () => undefined,
    findSaleAsync: async () => null,
    findRefundAsync: async () => null,
    findRefundReversalAsync: async () => null,
    findByProviderAdjustmentIdAsync: async () => null,
  };
});
vi.mock("../../../../../../payments/src/delivery", () => ({
  deliverSaleForWebhook: sale.deliverSaleForWebhook,
  saleDeliveryConfirmed: async () => false,
}));
vi.mock("../../../../../../payments/src/webhook_core", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../../../../../../payments/src/webhook_core")>();
  return {
    ...orig,
    withIdempotencyLock: async (_key: string, fn: (fence?: number) => Promise<unknown>) => fn(1),
    resolveProductByAlias: async (alias: string) => {
      const products: Record<string, { productId: string; creatorHandle: string; currency: string; checkoutMode: string }> = {
        polar_live_product: { productId: "polar_live_product", creatorHandle: "c1", currency: "USD", checkoutMode: "live" },
        polar_sandbox_product: { productId: "polar_sandbox_product", creatorHandle: "c1", currency: "USD", checkoutMode: "sandbox" },
      };
      return products[alias] ?? null;
    },
  };
});
vi.mock("../../../../../../payments/src/terms", () => ({
  effectiveCreatorSplitPctAsync: async () => 50,
  effectiveCreatorSplitPct: () => 50,
}));

const polarOn = vi.hoisted(() => ({ on: true }));
vi.mock("../../../../../../payments/src/settings_registry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../../../payments/src/settings_registry")>();
  return {
    ...actual,
    isEnabledPaymentProvider: (name: string) => (polarOn.on && name === "polar") || actual.isEnabledPaymentProvider(name),
  };
});

import { POST as sandboxPost } from "../polar/sandbox/route";
import { POST as productionPost } from "../polar/production/route";
import { POST as sharedPost } from "../route";
import { standardWebhookHeaders } from "./support/webhook_signer";
import { GLOBAL } from "../../../../../../payments/src/settings_registry";

const SANDBOX_KEY = "polar-routes-sandbox-secret";
const PRODUCTION_KEY = "polar-routes-production-secret";
const URL_ = "http://localhost:3000/api/billing/webhook";

const UNPAID = JSON.stringify({
  type: "order.created",
  data: { id: "ord_routes_unpaid", paid: false, total_amount: 0, currency: "usd", created_at: "2026-12-02T00:00:00.000Z", customer: { email: "b@example.com" } },
});

function request(body: string, headers: Record<string, string>): NextRequest {
  return new Request(URL_, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body }) as unknown as NextRequest;
}

describe("Polar sandbox and production endpoints verify only their own secret", () => {
  beforeEach(() => {
    polarOn.on = true;
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("POLAR_WEBHOOK_SECRET_SANDBOX", SANDBOX_KEY);
    vi.stubEnv("POLAR_WEBHOOK_SECRET_PRODUCTION", PRODUCTION_KEY);
  });
  afterEach(() => vi.unstubAllEnvs());

  it("the sandbox endpoint accepts a sandbox-signed delivery (200, unpaid order is ignored)", async () => {
    const res = await sandboxPost(request(UNPAID, standardWebhookHeaders(SANDBOX_KEY, "whid_rt_sb", UNPAID)));
    expect(res.status).toBe(200);
  });

  it("the sandbox endpoint rejects a production-signed delivery with 401 Unauthorized", async () => {
    const res = await sandboxPost(request(UNPAID, standardWebhookHeaders(PRODUCTION_KEY, "whid_rt_cross1", UNPAID)));
    expect(res.status).toBe(401);
  });

  it("the production endpoint accepts a production-signed delivery (200, unpaid order is ignored)", async () => {
    const res = await productionPost(request(UNPAID, standardWebhookHeaders(PRODUCTION_KEY, "whid_rt_pr", UNPAID)));
    expect(res.status).toBe(200);
  });

  it("the production endpoint rejects a sandbox-signed delivery with 401 Unauthorized", async () => {
    const res = await productionPost(request(UNPAID, standardWebhookHeaders(SANDBOX_KEY, "whid_rt_cross2", UNPAID)));
    expect(res.status).toBe(401);
  });
});

const PAID = (productId: string, saleId: string) =>
  JSON.stringify({
    type: "order.paid",
    data: { id: saleId, paid: true, total_amount: 900, currency: "usd", product_id: productId, created_at: "2026-12-02T00:00:00.000Z", customer: { email: "b@example.com" } },
  });

describe("a correctly signed sale is booked on its own endpoint, with its environment stored", () => {
  beforeEach(() => {
    polarOn.on = true;
    sale.persistSale.mockClear();
    sale.deliverSaleForWebhook.mockClear();
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("POLAR_WEBHOOK_SECRET_SANDBOX", SANDBOX_KEY);
    vi.stubEnv("POLAR_WEBHOOK_SECRET_PRODUCTION", PRODUCTION_KEY);
  });
  afterEach(() => vi.unstubAllEnvs());

  it("a sandbox-signed sale to the sandbox route for a sandbox product is booked (200) with environment=sandbox", async () => {
    const body = PAID("polar_sandbox_product", "ord_rt_sb_book");
    const res = await sandboxPost(request(body, standardWebhookHeaders(SANDBOX_KEY, "whid_rt_sb_book", body)));
    expect(res.status).toBe(200);
    expect(sale.persistSale.mock.calls[0][0]).toMatchObject({ sale_id: "ord_rt_sb_book", environment: "sandbox" });
    expect(sale.deliverSaleForWebhook).toHaveBeenCalledWith(expect.objectContaining({ saleId: "ord_rt_sb_book", environment: "sandbox" }));
  });

  it("a production-signed sale to the production route for a live product is booked (200) with environment=production", async () => {
    const body = PAID("polar_live_product", "ord_rt_pr_book");
    const res = await productionPost(request(body, standardWebhookHeaders(PRODUCTION_KEY, "whid_rt_pr_book", body)));
    expect(res.status).toBe(200);
    expect(sale.persistSale.mock.calls[0][0]).toMatchObject({ sale_id: "ord_rt_pr_book", environment: "production" });
    expect(sale.deliverSaleForWebhook).toHaveBeenCalledWith(expect.objectContaining({ saleId: "ord_rt_pr_book", environment: "production" }));
  });

  it("a sandbox-signed sale to the sandbox route for a LIVE product is refused (422) and nothing is written", async () => {
    const body = PAID("polar_live_product", "ord_rt_sb_live");
    const res = await sandboxPost(request(body, standardWebhookHeaders(SANDBOX_KEY, "whid_rt_sb_live", body)));
    expect(res.status).toBe(422);
    expect(sale.persistSale).not.toHaveBeenCalled();
    expect(sale.deliverSaleForWebhook).not.toHaveBeenCalled();
  });
});

describe("the shared webhook route never verifies Polar, and reports a Polar delivery sent to it", () => {
  beforeEach(() => {
    polarOn.on = true;
    sentry.captureMessage.mockClear();
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("POLAR_WEBHOOK_SECRET_SANDBOX", SANDBOX_KEY);
    vi.stubEnv("POLAR_WEBHOOK_SECRET_PRODUCTION", PRODUCTION_KEY);
  });
  afterEach(() => vi.unstubAllEnvs());

  it("answers a correctly signed Polar delivery 503 with Retry-After (never a final 400) and reports it to Sentry", async () => {
    const res = await sharedPost(request(UNPAID, standardWebhookHeaders(PRODUCTION_KEY, "whid_rt_shared", UNPAID)));
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe(String(GLOBAL.payments.retry_after_seconds));
    expect(sentry.captureMessage).toHaveBeenCalledTimes(1);
    expect(sentry.captureMessage.mock.calls[0][1]).toMatchObject({ level: "error", tags: { reason: "polar_on_shared_route" } });
  });

  it("does not report non-Polar traffic to Sentry", async () => {
    const res = await sharedPost(request("{}", {}));
    expect(res.status).toBe(400);
    expect(sentry.captureMessage).not.toHaveBeenCalled();
  });
});

describe("a server fault on a Polar endpoint is reported to Sentry, a refused signature is not", () => {
  beforeEach(() => {
    polarOn.on = true;
    sentry.captureException.mockClear();
    sentry.captureMessage.mockClear();
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("POLAR_WEBHOOK_SECRET_PRODUCTION", PRODUCTION_KEY);
  });
  afterEach(() => vi.unstubAllEnvs());

  it("the sandbox endpoint with its secret unset answers 500 and reports the fault to Sentry, without the secret value", async () => {
    vi.stubEnv("POLAR_WEBHOOK_SECRET_SANDBOX", "");
    const res = await sandboxPost(request(UNPAID, standardWebhookHeaders(SANDBOX_KEY, "whid_rt_500", UNPAID)));
    expect(res.status).toBe(500);
    expect(sentry.captureMessage).toHaveBeenCalledTimes(1);
    expect(sentry.captureMessage.mock.calls[0][1]).toMatchObject({ level: "error", tags: { surface: "billing_webhook" } });
    expect(JSON.stringify(sentry.captureMessage.mock.calls)).not.toContain(PRODUCTION_KEY);
    expect(JSON.stringify(sentry.captureMessage.mock.calls)).not.toContain(SANDBOX_KEY);
  });

  it("the production endpoint with its secret unset fails closed: 500 for a production-signed delivery, and no sandbox-secret fallback accepts a sandbox-signed one", async () => {
    vi.stubEnv("POLAR_WEBHOOK_SECRET_PRODUCTION", "");
    vi.stubEnv("POLAR_WEBHOOK_SECRET_SANDBOX", SANDBOX_KEY);
    vi.stubEnv("POLAR_WEBHOOK_SECRET", SANDBOX_KEY);
    const signedProduction = await productionPost(request(UNPAID, standardWebhookHeaders(PRODUCTION_KEY, "whid_rt_prod_unset", UNPAID)));
    expect(signedProduction.status).toBe(500);
    expect(sentry.captureMessage).toHaveBeenCalledTimes(1);
    expect(sentry.captureMessage.mock.calls[0][1]).toMatchObject({ tags: { surface: "billing_webhook" } });
    const signedSandbox = await productionPost(request(UNPAID, standardWebhookHeaders(SANDBOX_KEY, "whid_rt_prod_fallback", UNPAID)));
    expect(signedSandbox.status).not.toBe(200);
    expect(signedSandbox.status).toBe(500);
  });

  it("a production-signed delivery to the sandbox endpoint (401) is refused and is not reported as a server fault", async () => {
    vi.stubEnv("POLAR_WEBHOOK_SECRET_SANDBOX", SANDBOX_KEY);
    const res = await sandboxPost(request(UNPAID, standardWebhookHeaders(PRODUCTION_KEY, "whid_rt_401", UNPAID)));
    expect(res.status).toBe(401);
    expect(sentry.captureMessage).not.toHaveBeenCalled();
  });
});

describe("a sale the ledger refuses (an invalid environment) is a 500 that reaches Sentry, not a silent NULL row", () => {
  beforeEach(() => {
    polarOn.on = true;
    sale.persistSale.mockClear();
    sentry.captureMessage.mockClear();
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("POLAR_WEBHOOK_SECRET_PRODUCTION", PRODUCTION_KEY);
  });
  afterEach(() => vi.unstubAllEnvs());

  it("a ledger write that throws answers 500 and the handler reports it to Sentry with surface billing_webhook", async () => {
    sale.persistSale.mockRejectedValueOnce(new Error("sale environment must be sandbox or production; the sale was not recorded"));
    const body = PAID("polar_live_product", "ord_rt_pr_fault");
    const res = await productionPost(request(body, standardWebhookHeaders(PRODUCTION_KEY, "whid_rt_pr_fault", body)));
    expect(res.status).toBe(500);
    expect(sentry.captureMessage).toHaveBeenCalledTimes(1);
    expect(sentry.captureMessage.mock.calls[0][1]).toMatchObject({ level: "error", tags: { surface: "billing_webhook" } });
  });
});
