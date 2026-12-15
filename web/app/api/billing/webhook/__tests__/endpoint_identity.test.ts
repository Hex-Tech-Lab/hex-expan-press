// Webhook identity comes from the provider's own endpoint and secret (ADR 0069), not from a shared claim. The URL names
// the provider (registry `route`), and only that provider's verifier is offered the request. These tests pin both guard
// rails: the route selects one verifier, and that verifier's own secret must verify the delivery.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Webhook } from "standardwebhooks";

// Use the inline defaults, not a local data/settings/providers.json, so the expected routes are fixed on every machine.
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, existsSync: () => false };
});

import { webhookEndpoint } from "../verifiers";
import { DEFAULT_PAYMENT_PROVIDERS } from "../../../../../../payments/src/settings_registry";

const WHOP_SECRET = "fixture-whop-endpoint-secret-unit-only";
const POLAR_SECRET = "fixture-polar-endpoint-secret-unit-only";

/** Standard Webhooks headers over a body, signed with `secret` (the wire format both Whop and the other rail use). */
function signedBy(secret: string, body: string) {
  const id = "msg_endpoint_identity_1";
  const ts = Math.floor(Date.now() / 1000);
  const signature = new Webhook(Buffer.from(secret, "utf8").toString("base64")).sign(id, new Date(ts * 1000), body);
  return { "webhook-id": id, "webhook-timestamp": String(ts), "webhook-signature": signature } as Record<string, string>;
}

const REFUND_BODY = JSON.stringify({ type: "refund.created", data: { id: "ref_endpoint_identity_fixture" } });

describe("each route resolves to its own provider's verifier (ADR 0069)", () => {
  it("resolves whop and polar to their own adapters", () => {
    expect(webhookEndpoint("whop")?.adapter.providerName).toBe("whop");
    expect(webhookEndpoint("polar")?.adapter.providerName).toBe("polar");
  });

  it("answers an unknown route with nothing", () => {
    expect(webhookEndpoint("not-a-provider")).toBeUndefined();
    expect(webhookEndpoint("")).toBeUndefined();
  });

  it("gives every registry route exactly one provider, so no two endpoints share a route", () => {
    const routes = Object.values(DEFAULT_PAYMENT_PROVIDERS).map((p) => p.route);
    expect(new Set(routes).size).toBe(routes.length);
    for (const [name, setting] of Object.entries(DEFAULT_PAYMENT_PROVIDERS)) {
      expect(webhookEndpoint(setting.route)?.adapter.providerName, name).toBe(name);
    }
  });

  it("reports the launch switch per endpoint: whop on, polar off with the inline defaults", () => {
    expect(webhookEndpoint("whop")?.enabled).toBe(true);
    expect(webhookEndpoint("polar")?.enabled).toBe(false);
  });
});

describe("a delivery signed by one provider is refused by another provider's endpoint", () => {
  beforeEach(() => {
    vi.stubEnv("WHOP_SANDBOX_WEBHOOK_SECRET", WHOP_SECRET);
    vi.stubEnv("POLAR_WEBHOOK_SECRET", POLAR_SECRET);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("the Polar endpoint refuses a refund.created signed with the Whop secret", async () => {
    const polar = webhookEndpoint("polar")!.adapter;
    const res = await polar.parseAndValidateWebhook(signedBy(WHOP_SECRET, REFUND_BODY), REFUND_BODY);
    expect(res).toMatchObject({ isValid: false, httpStatus: 401 });
  });

  it("the Whop endpoint refuses a refund.created signed with the Polar secret", async () => {
    const whop = webhookEndpoint("whop")!.adapter;
    const res = await whop.parseAndValidateWebhook(signedBy(POLAR_SECRET, REFUND_BODY), REFUND_BODY);
    expect(res).toMatchObject({ isValid: false, httpStatus: 401 });
  });
});
