// A sale's mode comes from the name of the webhook secret that verified it (ADR-0078). Checkout refuses a rail whose secret names no
// mode, or not the product's mode, before the provider is called: the webhook would refuse the sale after the buyer had paid.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { testRouting } from "./support/test_routing";
import { withTermsRow } from "./support/terms_row";
import { GET, POST } from "../route";
import { GLOBAL } from "../../../../../../payments/src/settings_registry";

type Mode = "live" | "sandbox";
type Provider = "whop" | "paddle";
const state = vi.hoisted(() => ({ client: null as unknown, provider: "whop", mode: "live", secret: undefined as string | undefined, patch: {} as Record<string, unknown> }));
// These cases imitate a live site without its mail and lock settings. What happens without them: payments/test/delivery_gaps.test.ts.
vi.mock("../../../../../../payments/src/delivery_gaps", () => ({ deliveryGaps: () => [] }));

vi.mock("../../../../../../payments/src/supabase_admin", () => ({ getSupabaseAdmin: vi.fn(async () => state.client) }));
vi.mock("../../../../../../src/infrastructure/matrix_router/matrix_router", () => ({
  MatrixRouter: { getNextProvider: vi.fn(async () => state.provider) },
}));
vi.mock("../../../../../../payments/config/routing.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../../../payments/config/routing.ts")>();
  const { testRoutingConfig } = await import("./support/test_routing");
  return testRoutingConfig(actual);
});
vi.mock("../../../../../../payments/src/settings_registry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../../../payments/src/settings_registry")>();
  return {
    ...actual,
    isEnabledPaymentProvider: (name: string) => name === state.provider,
    // Everything agrees with the product except the secret's name and what a test patches.
    paymentProviderSetting: (name: string) => {
      const real = actual.paymentProviderSetting(name);
      const key = real?.api_key_env ? { api_key_env: `${name.toUpperCase()}_${state.mode.toUpperCase()}_API_KEY` } : {};
      return { ...real, ...key, provider_mode: state.mode, secret_env: state.secret, ...state.patch };
    },
  };
});
const spies = vi.hoisted(() => ({ whop: vi.fn(), fault: vi.fn() }));
vi.mock("../../../../../../src/adapters/payments/whop_checkout", () => ({ createWhopConsentCheckout: spies.whop }));
vi.mock("../../../../../../payments/src/fault_reporter", () => ({ reportPaymentFault: spies.fault }));

const PID = "57596c19-c550-4bde-b17a-e87b86d005c5";
const SHA = "a".repeat(64);
const API = "http://localhost:3000/api/billing/checkout";
const DB_REF = "abcdefghijklmnopqrst";
const RAIL: Record<Provider, Record<Mode, string>> = {
  whop: { live: "https://whop.com/checkout/plan_live", sandbox: "https://sandbox.whop.com/checkout/plan_test" },
  paddle: { live: "https://buy.paddle.com/live-rail", sandbox: "https://sandbox-buy.paddle.com/test-rail" },
};
const CONSENTS = ["C1_data_accuracy", "C2_release_approval", "C3_revenue_split"].map((kind) => ({
  id: kind, kind, decision: "given", product_id: PID, supersedes: null, document_sha256: SHA,
}));

function install(provider: Provider, mode: Mode, secret: string | undefined): void {
  Object.assign(state, { provider, mode, secret, patch: {} });
  if (secret) vi.stubEnv(secret, "unit-test-webhook-secret");
  vi.stubEnv(`${provider.toUpperCase()}_${mode.toUpperCase()}_API_KEY`, "unit-test-api-key");
  vi.stubEnv("PADDLE_ENVIRONMENT", mode === "live" ? "production" : "sandbox");
  testRouting.provider = provider;
  const row = {
    id: PID, store_product_id: "store_book_1", creator_id: "c0a80101-0000-4000-8000-000000000001", release_sha256: SHA,
    price_usd: "39.00", checkout_mode: mode, paddle_price_id: "pri_99", creators: { handle: "ada", is_house: false },
  };
  const rail = { provider, weight: 100, checkout_url: RAIL[provider][mode], active: true };
  const tables: Record<string, unknown> = {
    products: { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: row, error: null }) }) }) },
    consents: { select: () => ({ eq: () => ({ in: async () => ({ data: CONSENTS, error: null, count: CONSENTS.length }) }) }) },
    product_rails: { select: () => ({ eq: () => ({ order: async () => ({ data: [rail], error: null }) }) }) },
  };
  state.client = withTermsRow({ from: (table: string) => tables[table] });
}

const get = () => new NextRequest(`${API}?product=${PID}`, { headers: { accept: "application/json" } });
const post = (consent: boolean) =>
  new NextRequest(API, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({ product: PID, buyer_email: "b@example.com", buyer_email_confirm: "b@example.com", buyer_consent: consent }),
  });

async function expectRefused(res: Response, provider: Provider): Promise<void> {
  expect(res.status).toBe(503);
  expect(res.headers.get("location")).toBeNull();
  expect(res.headers.get("retry-after")).toBe(String(GLOBAL.payments.checkout_no_rail_retry_after_seconds));
  expect(await res.json()).toMatchObject({ ok: false, code: "no_active_rail" });
  expect(spies.whop).not.toHaveBeenCalled();
  expect(spies.fault).toHaveBeenCalledTimes(1);
  expect(spies.fault).toHaveBeenCalledWith(
    expect.any(Error),
    expect.objectContaining({ area: "billing.checkout", level: "error", tags: { path: "rail_credential_mode_mismatch", provider } }),
  );
}

// Every combination, not a pairwise sample: 2 providers, 2 product modes, 4 secret names.
const CASES = (["whop", "paddle"] as const).flatMap((provider) =>
  (["live", "sandbox"] as const).flatMap((mode) => {
    const name = provider.toUpperCase();
    return [`${name}_LIVE_WEBHOOK_SECRET`, `${name}_SANDBOX_WEBHOOK_SECRET`, `${name}_WEBHOOK_SECRET`, undefined].map((secret) => ({
      provider, mode, secret, sells: secret === `${name}_${mode.toUpperCase()}_WEBHOOK_SECRET`,
    }));
  }),
);

describe("checkout refuses a rail whose webhook secret cannot book the sale", () => {
  beforeEach(() => {
    for (const spy of Object.values(spies)) spy.mockReset();
    spies.whop.mockResolvedValue({ ok: true, url: "https://whop.com/checkout/ch_1", planId: "plan_live" });
    testRouting.kycPassed = true;
    vi.stubEnv("VERCEL_ENV", "preview");
    vi.stubEnv("PAYMENTS_LIVE_BOOKING_ENABLED", "true");
    vi.stubEnv("PAYMENTS_SANDBOX_CHECKOUT_ENABLED", "true");
    vi.stubEnv("PAYMENTS_SANDBOX_DATABASE_REF", DB_REF);
    vi.stubEnv("SUPABASE_URL", `https://${DB_REF}.supabase.co`);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    testRouting.provider = null;
    testRouting.kycPassed = null;
  });

  it.each(CASES)("$provider, $mode product, secret $secret: sells=$sells", async ({ provider, mode, secret, sells }) => {
    install(provider, mode, secret);
    const res = await GET(get());
    if (!sells) return expectRefused(res, provider);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain(new URL(RAIL[provider][mode]).host);
    expect(spies.fault).not.toHaveBeenCalled();
  });

  it.each([
    ["the webhook secret is empty", {}, "", "WHOP_LIVE_WEBHOOK_SECRET is not set"],
    ["the webhook secret is only spaces", {}, "  ", "WHOP_LIVE_WEBHOOK_SECRET is not set"],
    ["the API key is a sandbox one", { api_key_env: "WHOP_SANDBOX_API_KEY" }, "set", "API key mode is sandbox"],
    ["the API key's name says an unknown mode", { api_key_env: "WHOP_STAGING_API_KEY" }, "set", "API key mode is unnamed"],
    ["the API key's name says no mode", { api_key_env: "WHOP_API_KEY" }, "set", "API key mode is unnamed"],
  ])("a live Whop product with a live secret name is refused when %s", async (_case, patch, secret, reason) => {
    install("whop", "live", "WHOP_LIVE_WEBHOOK_SECRET");
    state.patch = patch;
    vi.stubEnv("WHOP_LIVE_WEBHOOK_SECRET", secret);
    // Every key has a value, so only the name can be the reason.
    vi.stubEnv("WHOP_STAGING_API_KEY", "unit-test-api-key");
    vi.stubEnv("WHOP_SANDBOX_API_KEY", "unit-test-api-key");
    vi.stubEnv("WHOP_API_KEY", "unit-test-api-key");
    await expectRefused(await GET(get()), "whop");
    expect((spies.fault.mock.calls[0]?.[0] as Error).message).toContain(reason);
  });

  it.each([["live", "sandbox"], ["sandbox", "production"], ["live", ""]] as const)("a %s Paddle product is refused when PADDLE_ENVIRONMENT is '%s'", async (mode, env) => {
    install("paddle", mode, `PADDLE_${mode.toUpperCase()}_WEBHOOK_SECRET`);
    vi.stubEnv("PADDLE_ENVIRONMENT", env);
    await expectRefused(await GET(get()), "paddle");
  });

  // A live product with a sandbox provider_mode is refused earlier, by the live readiness check.
  it("a sandbox product is refused when provider_mode is live, which would call the live API", async () => {
    install("whop", "sandbox", "WHOP_SANDBOX_WEBHOOK_SECRET");
    state.patch = { provider_mode: "live" };
    await expectRefused(await GET(get()), "whop");
  });

  it("a sandbox Whop product is refused when provider_mode is missing: its webhook would refuse the paid sale", async () => {
    install("whop", "sandbox", "WHOP_SANDBOX_WEBHOOK_SECRET");
    state.patch = { provider_mode: undefined };
    await expectRefused(await GET(get()), "whop");
  });

  it.each([
    ["the API key is a live one", "unit-test-api-key", { api_key_env: "WHOP_LIVE_API_KEY" }, "API key mode is live"],
    ["the API key is empty", "", {}, "WHOP_SANDBOX_API_KEY is not set"],
  ])("a sandbox Whop product is refused when %s", async (_case, value, patch, reason) => {
    install("whop", "sandbox", "WHOP_SANDBOX_WEBHOOK_SECRET");
    state.patch = patch;
    vi.stubEnv("WHOP_LIVE_API_KEY", "unit-test-api-key");
    vi.stubEnv("WHOP_SANDBOX_API_KEY", value);
    await expectRefused(await GET(get()), "whop");
    expect((spies.fault.mock.calls[0]?.[0] as Error).message).toContain(reason);
  });

  it("a sandbox Paddle product is refused when provider_mode is stated and is live", async () => {
    install("paddle", "sandbox", "PADDLE_SANDBOX_WEBHOOK_SECRET");
    state.patch = { provider_mode: "live" };
    await expectRefused(await GET(get()), "paddle");
  });

  it("control: Paddle needs no provider_mode, PADDLE_ENVIRONMENT says it", async () => {
    install("paddle", "sandbox", "PADDLE_SANDBOX_WEBHOOK_SECRET");
    state.patch = { provider_mode: undefined };
    expect((await GET(get())).status).toBe(302);
  });

  it.each(["", "  ", undefined])("a live Whop product is refused when the API key's value is '%s'", async (value) => {
    install("whop", "live", "WHOP_LIVE_WEBHOOK_SECRET");
    vi.stubEnv("WHOP_LIVE_API_KEY", value);
    await expectRefused(await GET(get()), "whop");
    expect((spies.fault.mock.calls[0]?.[0] as Error).message).toContain("WHOP_LIVE_API_KEY is not set");
  });

  it("a consented Whop buyer is refused before the Whop API is called", async () => {
    install("whop", "live", "WHOP_SANDBOX_WEBHOOK_SECRET");
    await expectRefused(await POST(post(true)), "whop");
  });

  it("control: the same buyer reaches the Whop API once the secret names the product's mode", async () => {
    install("whop", "live", "WHOP_LIVE_WEBHOOK_SECRET");
    expect((await POST(post(true))).status).toBe(200);
    expect(spies.whop).toHaveBeenCalledTimes(1);
  });

  it("a Paddle buyer is refused before the overlay payload", async () => {
    install("paddle", "live", "PADDLE_WEBHOOK_SECRET");
    vi.stubEnv(GLOBAL.payments.paddle.overlay.client_token_env, "live_tok_test");
    vi.stubEnv(GLOBAL.payments.paddle.overlay.environment_env, "production");
    await expectRefused(await POST(post(false)), "paddle");
  });
});
