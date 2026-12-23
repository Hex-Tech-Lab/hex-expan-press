// The Whop sandbox deployment loads its providers from EXPAN_SETTINGS_PROVIDERS, a JSON built from DEFAULT_PAYMENT_PROVIDERS with
// whop enabled. A sale verified with that deployment's secret must resolve to sandbox (ADR-0078 Decision 1) and pass the booking
// switches. The registry loader, the endpoint lookup, the Whop verifier and the mode code are all real here.
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import { randomBytes } from "node:crypto";
import { Webhook } from "standardwebhooks";
import { DEFAULT_PAYMENT_PROVIDERS } from "../../../../../../payments/src/settings_registry";

const SANDBOX_SECRET = randomBytes(24).toString("hex");

const usd = (amount: string) => ({ amount, currency: "usd", decimals: 2, display_decimals: 2 });
const SALE = {
  type: "payment.succeeded",
  data: {
    id: "pay_deployment_001",
    subtotal: usd("9.00"),
    tax_amount: usd("1.26"),
    tax_behavior: "exclusive",
    total: usd("10.26"),
    usd_total: usd("10.26"),
    presentment_total: usd("10.26"),
    presentment_tax_amount: usd("1.26"),
    customer_email: "buyer@example.com",
    product_id: "prod_deployment_001",
    paid_at: "2026-12-03T14:34:30.076Z",
    billing_address: { country: "US" },
  },
};

function deploymentSettings(whop: Record<string, unknown> = {}): string {
  return JSON.stringify({ payments: { ...DEFAULT_PAYMENT_PROVIDERS, whop: { ...DEFAULT_PAYMENT_PROVIDERS.whop, enabled: true, ...whop } } });
}

/** Loads a fresh registry from the given settings, as a cold start does, and posts one sale signed with `secret` to the whop endpoint. */
async function verifySale(settings: string, secret: string) {
  vi.stubEnv("EXPAN_SETTINGS_PROVIDERS", settings);
  vi.resetModules();
  const { webhookEndpoint } = await import("../verifiers");
  const registry = await import("../../../../../../payments/src/settings_registry");
  const endpoint = webhookEndpoint("whop");
  if (!endpoint) throw new Error("no whop endpoint");
  const body = JSON.stringify(SALE);
  const sentAt = new Date(Math.floor(Date.now() / 1000) * 1000);
  const headers = {
    "webhook-id": "msg_deployment_1",
    "webhook-timestamp": String(sentAt.getTime() / 1000),
    "webhook-signature": new Webhook(Buffer.from(secret, "utf8").toString("base64")).sign("msg_deployment_1", sentAt, body),
  };
  return { enabled: endpoint.enabled, registry, result: await endpoint.adapter.parseAndValidateWebhook(headers, body) };
}

describe("Whop sale mode with the sandbox deployment's settings", () => {
  // The first load compiles the whole webhook module graph. Done here, under the longer hook limit, so a busy machine cannot time out the first sale.
  beforeAll(async () => {
    await import("../verifiers");
  });
  beforeEach(() => {
    vi.stubEnv("WHOP_SANDBOX_WEBHOOK_SECRET", SANDBOX_SECRET);
    vi.stubEnv("WHOP_SANDBOX_API_KEY", "unit-test-placeholder");
    vi.stubEnv("PAYMENTS_LIVE_BOOKING_ENABLED", "false");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("a sale verified with WHOP_SANDBOX_WEBHOOK_SECRET is a sandbox sale that the sandbox switches book", async () => {
    vi.stubEnv("PAYMENTS_SANDBOX_CHECKOUT_ENABLED", "true");
    vi.stubEnv("PAYMENTS_SANDBOX_DATABASE_REF", "unitwhop");
    vi.stubEnv("SUPABASE_URL", "https://unitwhop.supabase.co");
    const { enabled, registry, result } = await verifySale(deploymentSettings(), SANDBOX_SECRET);
    expect(enabled).toBe(true);
    expect(result).toMatchObject({
      isValid: true,
      event: { eventType: "sale_completed", providerName: "whop", saleId: "pay_deployment_001", providerMode: "sandbox" },
    });
    expect(registry.bookingAllowed("sandbox")).toBe(true);
    expect(registry.bookingAllowed("live")).toBe(false);
  });

  it("the same settings refuse a sale signed with any other secret", async () => {
    const { result } = await verifySale(deploymentSettings(), randomBytes(24).toString("hex"));
    expect(result).toMatchObject({ isValid: false, httpStatus: 401 });
  });

  it("settings that name a live secret and live mode give a live sale", async () => {
    const liveSecret = randomBytes(24).toString("hex");
    vi.stubEnv("WHOP_LIVE_WEBHOOK_SECRET", liveSecret);
    const { result } = await verifySale(deploymentSettings({ secret_env: "WHOP_LIVE_WEBHOOK_SECRET", provider_mode: "live" }), liveSecret);
    expect(result).toMatchObject({ isValid: true, event: { eventType: "sale_completed", providerMode: "live" } });
  });

  it.each([
    ["live mode on the sandbox secret", { provider_mode: "live" }, "WHOP_SANDBOX_WEBHOOK_SECRET"],
    ["a secret whose name carries no mode", { secret_env: "WHOP_WEBHOOK_SECRET" }, "WHOP_WEBHOOK_SECRET"],
  ])("%s is refused 500, so Whop retries once the settings are fixed", async (_case, whop, secretEnv) => {
    vi.stubEnv(secretEnv, SANDBOX_SECRET);
    const { result } = await verifySale(deploymentSettings(whop), SANDBOX_SECRET);
    expect(result).toMatchObject({ isValid: false, httpStatus: 500, reported: true });
  });
});
