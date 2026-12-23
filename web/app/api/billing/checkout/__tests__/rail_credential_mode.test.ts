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
const state = vi.hoisted(() => ({ client: null as unknown, provider: "whop", mode: "live", secret: undefined as string | undefined }));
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
    // provider_mode always agrees with the product, so only the secret's name can cause a refusal here.
    paymentProviderSetting: (name: string) => ({ ...actual.paymentProviderSetting(name), provider_mode: state.mode, secret_env: state.secret }),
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
  Object.assign(state, { provider, mode, secret });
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
