// Polar sandbox/production split. Each environment has its own signing secret and access token, its own webhook route,
// and its own SDK client. A delivery is verified only against its own environment's secret, and a sale carries the
// environment of the route that verified it. The SDK is mocked so no network call is made and no .env is read.
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import crypto from "node:crypto";

const createPolarMock = vi.hoisted(() => vi.fn());
const checkoutsCreateMock = vi.hoisted(() => vi.fn());
vi.mock("@polar-sh/sdk/2026-10", () => ({ createPolar: createPolarMock }));

import { PolarAdapter, polarEnvVar, polarSuccessUrl } from "../polar.adapter.ts";
import { GLOBAL } from "../../../../payments/src/settings_registry.ts";
import type { SaleCompletedEvent } from "../../../domain/payments/payments.port.ts";

const SANDBOX_KEY = "polar-env-test-sandbox-secret";
const PRODUCTION_KEY = "polar-env-test-production-secret";

function sign(key: string, payload: string) {
  const id = "whid_env_0001";
  const ts = Math.floor(Date.now() / 1000).toString();
  const sig = crypto.createHmac("sha256", Buffer.from(key, "utf8")).update(`${id}.${ts}.${payload}`).digest("base64");
  return { "webhook-id": id, "webhook-timestamp": ts, "webhook-signature": `v1,${sig}` };
}

const PAID_ORDER = JSON.stringify({
  type: "order.paid",
  data: {
    id: "ord_env_0001",
    paid: true,
    total_amount: 900,
    currency: "usd",
    product_id: "polar_prod_env_0001",
    created_at: "2026-12-02T00:00:00.000Z",
    customer: { email: "buyer@example.com" },
  },
});

describe("Polar environment secrets (each secret verifies only its own endpoint)", () => {
  beforeEach(() => {
    vi.stubEnv("POLAR_WEBHOOK_SECRET_SANDBOX", SANDBOX_KEY);
    vi.stubEnv("POLAR_WEBHOOK_SECRET_PRODUCTION", PRODUCTION_KEY);
  });
  afterEach(() => vi.unstubAllEnvs());

  it("the sandbox endpoint accepts a sandbox-signed delivery", async () => {
    const res = await new PolarAdapter("sandbox").parseAndValidateWebhook(sign(SANDBOX_KEY, PAID_ORDER), PAID_ORDER);
    expect(res.isValid).toBe(true);
  });

  it("the sandbox endpoint rejects a production-signed delivery with 401 Unauthorized", async () => {
    const res = await new PolarAdapter("sandbox").parseAndValidateWebhook(sign(PRODUCTION_KEY, PAID_ORDER), PAID_ORDER);
    expect(res.isValid).toBe(false);
    expect((res as { httpStatus?: number }).httpStatus).toBe(401);
  });

  it("the production endpoint accepts a production-signed delivery", async () => {
    const res = await new PolarAdapter("production").parseAndValidateWebhook(sign(PRODUCTION_KEY, PAID_ORDER), PAID_ORDER);
    expect(res.isValid).toBe(true);
  });

  it("the production endpoint rejects a sandbox-signed delivery with 401 Unauthorized", async () => {
    const res = await new PolarAdapter("production").parseAndValidateWebhook(sign(SANDBOX_KEY, PAID_ORDER), PAID_ORDER);
    expect(res.isValid).toBe(false);
    expect((res as { httpStatus?: number }).httpStatus).toBe(401);
  });

  it("a missing environment secret fails closed with 500 and names the variable, never a value", async () => {
    vi.stubEnv("POLAR_WEBHOOK_SECRET_SANDBOX", "");
    const res = await new PolarAdapter("sandbox").parseAndValidateWebhook(sign(SANDBOX_KEY, PAID_ORDER), PAID_ORDER);
    expect(res.isValid).toBe(false);
    expect((res as { httpStatus?: number; error?: string }).httpStatus).toBe(500);
    expect((res as { error?: string }).error).toBe("POLAR_WEBHOOK_SECRET_SANDBOX not configured");
  });

  it("the legacy shared POLAR_WEBHOOK_SECRET is no longer read by any environment", async () => {
    vi.stubEnv("POLAR_WEBHOOK_SECRET", SANDBOX_KEY);
    vi.stubEnv("POLAR_WEBHOOK_SECRET_SANDBOX", "");
    const res = await new PolarAdapter("sandbox").parseAndValidateWebhook(sign(SANDBOX_KEY, PAID_ORDER), PAID_ORDER);
    expect(res.isValid).toBe(false);
    expect((res as { httpStatus?: number }).httpStatus).toBe(500);
  });

  it("resolves the variable names from the settings registry", () => {
    expect(polarEnvVar("secret", "sandbox")).toBe("POLAR_WEBHOOK_SECRET_SANDBOX");
    expect(polarEnvVar("secret", "production")).toBe("POLAR_WEBHOOK_SECRET_PRODUCTION");
    expect(polarEnvVar("token", "sandbox")).toBe("POLAR_ACCESS_TOKEN_SANDBOX");
    expect(polarEnvVar("token", "production")).toBe("POLAR_ACCESS_TOKEN_PRODUCTION");
  });
});

describe("Polar sale environment (set from the verifying route, never the payload)", () => {
  beforeEach(() => {
    vi.stubEnv("POLAR_WEBHOOK_SECRET_SANDBOX", SANDBOX_KEY);
    vi.stubEnv("POLAR_WEBHOOK_SECRET_PRODUCTION", PRODUCTION_KEY);
  });
  afterEach(() => vi.unstubAllEnvs());

  it("a sandbox route marks the sale providerMode sandbox", async () => {
    const res = await new PolarAdapter("sandbox").parseAndValidateWebhook(sign(SANDBOX_KEY, PAID_ORDER), PAID_ORDER);
    expect((res as { event: SaleCompletedEvent }).event.providerMode).toBe("sandbox");
  });

  it("a production route marks the sale providerMode live", async () => {
    const res = await new PolarAdapter("production").parseAndValidateWebhook(sign(PRODUCTION_KEY, PAID_ORDER), PAID_ORDER);
    expect((res as { event: SaleCompletedEvent }).event.providerMode).toBe("live");
  });

  it("a payload that claims livemode or environment cannot change the mode (Polar sends no livemode field)", async () => {
    const forged = JSON.stringify({ ...JSON.parse(PAID_ORDER), livemode: true, environment: "production" });
    const res = await new PolarAdapter("sandbox").parseAndValidateWebhook(sign(SANDBOX_KEY, forged), forged);
    expect((res as { event: SaleCompletedEvent }).event.providerMode).toBe("sandbox");
  });
});

describe("Polar checkout (server-side SDK, success_url with the checkout placeholder)", () => {
  beforeEach(() => {
    createPolarMock.mockReset();
    checkoutsCreateMock.mockReset();
    checkoutsCreateMock.mockResolvedValue({ id: "chk_1", url: "https://sandbox.polar.sh/checkout/chk_1" });
    createPolarMock.mockReturnValue({ checkouts: { create: checkoutsCreateMock } });
    vi.stubEnv("POLAR_ACCESS_TOKEN_SANDBOX", "polar-env-test-sandbox-token");
    vi.stubEnv("POLAR_ACCESS_TOKEN_PRODUCTION", "polar-env-test-production-token");
  });
  afterEach(() => vi.unstubAllEnvs());

  const command = (successUrl: string, attributionId?: string) => ({
    productId: "polar_prod_env_0001",
    userId: "u1",
    buyerEmail: "buyer@example.com",
    successUrl,
    ...(attributionId ? { attributionId } : {}),
  });

  it("creates the session through the SDK with success_url carrying the literal {CHECKOUT_ID} placeholder", async () => {
    await new PolarAdapter("sandbox").createCheckout(command("https://expanpress.com/books/ada/thanks"));
    expect(checkoutsCreateMock).toHaveBeenCalledTimes(1);
    const body = checkoutsCreateMock.mock.calls[0][0] as Record<string, unknown>;
    expect(body.success_url).toBe("https://expanpress.com/books/ada/thanks?checkout_id={CHECKOUT_ID}");
  });

  it("sends the product, the buyer email, and our order reference as metadata", async () => {
    await new PolarAdapter("sandbox").createCheckout(command("https://expanpress.com/books/ada/thanks", "attr_123"));
    const body = checkoutsCreateMock.mock.calls[0][0] as { products: string[]; customer_email: string; metadata: Record<string, string> };
    expect(body.products).toEqual(["polar_prod_env_0001"]);
    expect(body.customer_email).toBe("buyer@example.com");
    expect(body.metadata.reference_id).toBe("attr_123");
    expect(body.metadata.order_ref).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("uses the sandbox client and token for a sandbox adapter, and the production pair for production", async () => {
    await new PolarAdapter("sandbox").createCheckout(command("https://expanpress.com/books/ada/thanks"));
    expect(createPolarMock).toHaveBeenLastCalledWith({ accessToken: "polar-env-test-sandbox-token", environment: "sandbox" });
    await new PolarAdapter("production").createCheckout(command("https://expanpress.com/books/ada/thanks"));
    expect(createPolarMock).toHaveBeenLastCalledWith({ accessToken: "polar-env-test-production-token", environment: "production" });
  });

  it("returns the SDK checkout URL with the branding theme applied, not a hosted polar.sh link", async () => {
    const out = await new PolarAdapter("sandbox").createCheckout(command("https://expanpress.com/books/ada/thanks"));
    const parsed = new URL(out.checkoutUrl);
    expect(parsed.origin + parsed.pathname).toBe("https://sandbox.polar.sh/checkout/chk_1");
    expect(parsed.searchParams.get("theme")).toBe(GLOBAL.branding.theme_mode);
  });

  it("refuses a success URL on any origin other than the registry storefront, before any SDK call", async () => {
    await expect(new PolarAdapter("sandbox").createCheckout(command("https://attacker.example/thanks"))).rejects.toThrow(/storefront origin/);
    expect(checkoutsCreateMock).not.toHaveBeenCalled();
  });

  it("refuses a non-https success URL", async () => {
    await expect(new PolarAdapter("sandbox").createCheckout(command("http://expanpress.com/books/ada/thanks"))).rejects.toThrow(/storefront origin/);
    expect(checkoutsCreateMock).not.toHaveBeenCalled();
  });

  it("fails closed when the environment access token is missing, naming the variable and never a value", async () => {
    vi.stubEnv("POLAR_ACCESS_TOKEN_SANDBOX", "");
    await expect(new PolarAdapter("sandbox").createCheckout(command("https://expanpress.com/books/ada/thanks"))).rejects.toThrow("POLAR_ACCESS_TOKEN_SANDBOX not configured");
    expect(checkoutsCreateMock).not.toHaveBeenCalled();
  });

  it("fails closed when the production access token is missing, so a production checkout never falls back to the sandbox token", async () => {
    vi.stubEnv("POLAR_ACCESS_TOKEN_PRODUCTION", "");
    await expect(new PolarAdapter("production").createCheckout(command("https://expanpress.com/books/ada/thanks"))).rejects.toThrow("POLAR_ACCESS_TOKEN_PRODUCTION not configured");
    expect(checkoutsCreateMock).not.toHaveBeenCalled();
    expect(createPolarMock).not.toHaveBeenCalledWith(expect.objectContaining({ accessToken: "polar-env-test-sandbox-token" }));
  });
});

describe("polarSuccessUrl", () => {
  it("appends checkout_id to a URL with no query", () => {
    expect(polarSuccessUrl("https://expanpress.com/books/ada/thanks")).toBe("https://expanpress.com/books/ada/thanks?checkout_id={CHECKOUT_ID}");
  });

  it("appends with & to a URL that already has a query, and replaces any checkout_id already there", () => {
    expect(polarSuccessUrl("https://expanpress.com/books/ada/thanks?ref=x&checkout_id=old")).toBe(
      "https://expanpress.com/books/ada/thanks?ref=x&checkout_id={CHECKOUT_ID}",
    );
  });

  it("rejects a URL carrying a fragment", () => {
    expect(() => polarSuccessUrl("https://expanpress.com/books/ada/thanks#frag")).toThrow(/storefront origin/);
  });
});
