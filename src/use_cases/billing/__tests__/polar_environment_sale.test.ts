// Polar environment on the sale path: a sandbox-verified delivery is booked only against a sandbox product, a production
// delivery only against a live product, and the environment is stamped on the sale record and on the buyer download
// link. The real Polar adapter verifies the signature. The ledger, delivery and lock are stubbed, so nothing is written.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import crypto from "node:crypto";

const mocks = vi.hoisted(() => ({
  persistSale: vi.fn(async (sale: Record<string, unknown>) => sale),
  mirrorToLocalLedger: vi.fn(async () => undefined),
  deliverSaleForWebhook: vi.fn(async () => undefined),
}));

vi.mock("../../../../payments/src/ledger.ts", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../../../../payments/src/ledger.ts")>();
  return {
    ...orig,
    persistSale: mocks.persistSale,
    mirrorToLocalLedger: mocks.mirrorToLocalLedger,
    findSaleAsync: async () => null,
    findRefundAsync: async () => null,
    findRefundReversalAsync: async () => null,
    findByProviderAdjustmentIdAsync: async () => null,
  };
});

vi.mock("../../../../payments/src/delivery.ts", () => ({
  deliverSaleForWebhook: mocks.deliverSaleForWebhook,
  saleDeliveryConfirmed: async () => false,
}));

vi.mock("../../../../payments/src/webhook_core.ts", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../../../../payments/src/webhook_core.ts")>();
  return {
    ...orig,
    // The lock is not under test here: run the sale path directly.
    withIdempotencyLock: async (_key: string, fn: (fence?: number) => Promise<unknown>) => fn(1),
    resolveProductByAlias: async (alias: string) => {
      // One product per checkout_mode, so the mode gate is exercised for both environments.
      const products: Record<string, { productId: string; creatorHandle: string; currency: string; checkoutMode: string }> = {
        polar_live_product: { productId: "polar_live_product", creatorHandle: "c1", currency: "USD", checkoutMode: "live" },
        polar_sandbox_product: { productId: "polar_sandbox_product", creatorHandle: "c1", currency: "USD", checkoutMode: "sandbox" },
      };
      return products[alias] ?? null;
    },
  };
});

vi.mock("../../../../payments/src/terms.ts", () => ({
  effectiveCreatorSplitPctAsync: async () => 50,
  effectiveCreatorSplitPct: () => 50,
}));

import { processBillingWebhookUseCase } from "../process_billing_webhook.ts";
import { PolarAdapter } from "../../../adapters/payments/polar.adapter.ts";

const SANDBOX_KEY = "polar-sale-env-sandbox-secret";
const PRODUCTION_KEY = "polar-sale-env-production-secret";

function sign(key: string, body: string) {
  const id = "whid_sale_env_0001";
  const ts = Math.floor(Date.now() / 1000).toString();
  const sig = crypto.createHmac("sha256", Buffer.from(key, "utf8")).update(`${id}.${ts}.${body}`).digest("base64");
  return { "webhook-id": id, "webhook-timestamp": ts, "webhook-signature": `v1,${sig}` };
}

const orderFor = (productId: string, saleId: string) =>
  JSON.stringify({
    type: "order.paid",
    data: {
      id: saleId,
      paid: true,
      total_amount: 900,
      currency: "usd",
      product_id: productId,
      created_at: "2026-12-02T00:00:00.000Z",
      customer: { email: "buyer@example.com" },
    },
  });

describe("Polar sale environment (sale record and download link)", () => {
  beforeEach(() => {
    vi.stubEnv("POLAR_WEBHOOK_SECRET_SANDBOX", SANDBOX_KEY);
    vi.stubEnv("POLAR_WEBHOOK_SECRET_PRODUCTION", PRODUCTION_KEY);
    mocks.persistSale.mockClear();
    mocks.deliverSaleForWebhook.mockClear();
    mocks.mirrorToLocalLedger.mockClear();
  });
  afterEach(() => vi.unstubAllEnvs());

  it("a sandbox delivery for a sandbox product is booked with environment=sandbox and a sandbox-flagged link", async () => {
    const body = orderFor("polar_sandbox_product", "ord_sb_0001");
    await processBillingWebhookUseCase({ headers: sign(SANDBOX_KEY, body), body }, [new PolarAdapter("sandbox")]);
    expect(mocks.persistSale).toHaveBeenCalledTimes(1);
    expect(mocks.persistSale.mock.calls[0][0]).toMatchObject({ sale_id: "ord_sb_0001", environment: "sandbox" });
    expect(mocks.deliverSaleForWebhook).toHaveBeenCalledWith(expect.objectContaining({ saleId: "ord_sb_0001", environment: "sandbox" }));
  });

  it("a production delivery for a live product is booked with environment=production and a real link", async () => {
    const body = orderFor("polar_live_product", "ord_live_0001");
    await processBillingWebhookUseCase({ headers: sign(PRODUCTION_KEY, body), body }, [new PolarAdapter("production")]);
    expect(mocks.persistSale.mock.calls[0][0]).toMatchObject({ sale_id: "ord_live_0001", environment: "production" });
    expect(mocks.deliverSaleForWebhook).toHaveBeenCalledWith(expect.objectContaining({ saleId: "ord_live_0001", environment: "production" }));
  });

  it("a sandbox event for a LIVE product is refused before any write: no production record, no production link", async () => {
    const body = orderFor("polar_live_product", "ord_sb_live_0001");
    await expect(
      processBillingWebhookUseCase({ headers: sign(SANDBOX_KEY, body), body }, [new PolarAdapter("sandbox")]),
    ).rejects.toMatchObject({ name: "SALE_MODE_MISMATCH", httpStatus: 422 });
    expect(mocks.persistSale).not.toHaveBeenCalled();
    expect(mocks.deliverSaleForWebhook).not.toHaveBeenCalled();
  });

  it("a production event for a SANDBOX product is refused before any write", async () => {
    const body = orderFor("polar_sandbox_product", "ord_live_sb_0001");
    await expect(
      processBillingWebhookUseCase({ headers: sign(PRODUCTION_KEY, body), body }, [new PolarAdapter("production")]),
    ).rejects.toMatchObject({ httpStatus: 422 });
    expect(mocks.persistSale).not.toHaveBeenCalled();
    expect(mocks.deliverSaleForWebhook).not.toHaveBeenCalled();
  });

  it("a sandbox-signed delivery offered only the production verifier is not verified and writes nothing", async () => {
    const body = orderFor("polar_live_product", "ord_cross_0001");
    await expect(
      processBillingWebhookUseCase({ headers: sign(SANDBOX_KEY, body), body }, [new PolarAdapter("production")]),
    ).rejects.toMatchObject({ httpStatus: 401 });
    expect(mocks.persistSale).not.toHaveBeenCalled();
    expect(mocks.deliverSaleForWebhook).not.toHaveBeenCalled();
  });
});
