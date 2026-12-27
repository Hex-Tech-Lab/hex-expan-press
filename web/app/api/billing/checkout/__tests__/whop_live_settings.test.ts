// What opens a live Whop checkout. Whop's identity check has passed (payments/config/routing.ts), so the lock is now in the
// deployment: its own provider settings, its live keys, and the live booking switch. Nothing is mocked here except the environment.
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PAYMENT_PROVIDERS } from "../../../../../../payments/src/settings_registry";

const LIVE_WHOP = { secret_env: "WHOP_LIVE_WEBHOOK_SECRET", api_key_env: "WHOP_LIVE_API_KEY", provider_mode: "live" };

/** Loads the settings as a cold start does, and says what stops a checkout of `mode` on the Whop rail. */
async function stopsCheckout(mode: "live" | "sandbox", whop: Record<string, unknown>) {
  vi.stubEnv("EXPAN_SETTINGS_PROVIDERS", JSON.stringify({ payments: { ...DEFAULT_PAYMENT_PROVIDERS, whop: { ...DEFAULT_PAYMENT_PROVIDERS.whop, ...whop } } }));
  vi.resetModules();
  const { PAYMENT_ROUTING } = await import("../../../../../../payments/config/routing");
  const { liveRailReadinessProblem, railCredentialProblem } = await import("../checkout-helpers");
  const { bookingAllowed, isEnabledPaymentProvider } = await import("../../../../../../payments/src/settings_registry");
  return {
    on: isEnabledPaymentProvider("whop"),
    notReady: liveRailReadinessProblem(mode, "whop", PAYMENT_ROUTING.kyc_passed),
    credential: railCredentialProblem(mode, "whop"),
    books: bookingAllowed(mode),
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("live Whop checkout", () => {
  it("is open with live settings, live keys and the live booking switch", async () => {
    vi.stubEnv("WHOP_LIVE_WEBHOOK_SECRET", "unit-test-placeholder");
    vi.stubEnv("WHOP_LIVE_API_KEY", "unit-test-placeholder");
    vi.stubEnv("PAYMENTS_LIVE_BOOKING_ENABLED", "true");
    expect(await stopsCheckout("live", LIVE_WHOP)).toEqual({ on: true, notReady: null, credential: null, books: true });
  });

  it("stays shut on a deployment with the sandbox settings, whose own sandbox checkout still works", async () => {
    vi.stubEnv("WHOP_SANDBOX_WEBHOOK_SECRET", "unit-test-placeholder");
    vi.stubEnv("WHOP_SANDBOX_API_KEY", "unit-test-placeholder");
    vi.stubEnv("PAYMENTS_LIVE_BOOKING_ENABLED", "false");
    expect(await stopsCheckout("live", {})).toEqual({
      on: true,
      notReady: { providerMode: "sandbox", kycPassed: true },
      credential: "webhook secret mode is sandbox",
      books: false,
    });
    expect(await stopsCheckout("sandbox", {})).toMatchObject({ notReady: null, credential: null });
  });

  it.each([
    ["the live webhook secret is missing", LIVE_WHOP, { WHOP_LIVE_WEBHOOK_SECRET: "" }, "WHOP_LIVE_WEBHOOK_SECRET is not set"],
    ["the live API key is missing", LIVE_WHOP, { WHOP_LIVE_API_KEY: "" }, "WHOP_LIVE_API_KEY is not set"],
    ["the live settings still name the sandbox secret", { ...LIVE_WHOP, secret_env: "WHOP_SANDBOX_WEBHOOK_SECRET" }, {}, "webhook secret mode is sandbox"],
    ["the live settings still name the sandbox API key", { ...LIVE_WHOP, api_key_env: "WHOP_SANDBOX_API_KEY" }, {}, "API key mode is sandbox"],
  ])("stays shut when %s", async (_case, whop, missing, reason) => {
    for (const [name, value] of Object.entries({ WHOP_LIVE_WEBHOOK_SECRET: "unit-test-placeholder", WHOP_LIVE_API_KEY: "unit-test-placeholder", ...missing })) vi.stubEnv(name, value);
    expect((await stopsCheckout("live", whop)).credential).toBe(reason);
  });

  it("is off when the live settings do not switch Whop on", async () => {
    expect((await stopsCheckout("live", { ...LIVE_WHOP, enabled: false })).on).toBe(false);
  });

  it("does not book while the live booking switch is off", async () => {
    vi.stubEnv("PAYMENTS_LIVE_BOOKING_ENABLED", "false");
    expect((await stopsCheckout("live", LIVE_WHOP)).books).toBe(false);
  });
});
