import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { launchedLiveSwitch } from "./support/live_switch";
import { NextRequest } from "next/server";
import { GET } from "../route";
import { MatrixRouter } from "../../../../../../src/infrastructure/matrix_router/matrix_router";
import { GLOBAL } from "../../../../../../payments/src/settings_registry";

const adminModule = vi.hoisted(() => ({
  mockAdminClient: null as unknown,
}));

const sentry = vi.hoisted(() => ({ captureException: vi.fn() }));
// These cases imitate a live site without its mail and lock settings. What happens without them: payments/test/delivery_gaps.test.ts.
vi.mock("../../../../../../payments/src/delivery_gaps", () => ({ deliveryGaps: () => [] }));

vi.mock("@sentry/nextjs", () => ({ captureException: sentry.captureException }));

const registryOverride = vi.hoisted(() => ({
  sandboxCheckoutEnabled: undefined as boolean | undefined,
}));

vi.mock("../../../../../../payments/src/settings_registry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../../../payments/src/settings_registry")>();
  const { providerInMode } = await import("./support/provider_in_mode");
  return {
    ...actual,
    paymentProviderSetting: (name: string) => providerInMode(name, actual.paymentProviderSetting(name), "live"),
    GLOBAL: new Proxy(actual.GLOBAL, {
      get(target, prop, receiver) {
        if (prop === "payments" && registryOverride.sandboxCheckoutEnabled !== undefined) {
          return {
            ...target.payments,
            sandbox_checkout_enabled: registryOverride.sandboxCheckoutEnabled,
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }),
  };
});

// A live sale also needs the provider's verification to have passed; the real config says not yet.
vi.mock("../../../../../../payments/config/routing", async (importOriginal) => {
  const { everyProviderVerified } = await import("./support/provider_in_mode");
  return everyProviderVerified(await importOriginal<typeof import("../../../../../../payments/config/routing")>());
});

vi.mock("../../../../../../payments/src/supabase_admin", () => ({
  getSupabaseAdmin: vi.fn(async () => (await import("./support/terms_row")).withTermsRow(adminModule.mockAdminClient)),
}));

vi.mock("../../../../../../src/infrastructure/matrix_router/matrix_router", () => ({
  MatrixRouter: { getNextProvider: vi.fn().mockResolvedValue("whop") },
}));

const PID = "57596c19-c550-4bde-b17a-e87b86d005c5";
const OWNER_ID = "c0a80101-0000-4000-8000-000000000001";
const RELEASE_SHA = "a".repeat(64);
const CHECKOUT_URL = `http://localhost:3000/api/billing/checkout?product=${PID}`;

function makeAdminClient(
  checkoutMode = "live",
  rails: Array<{ provider: string; weight: number; checkout_url: string; active: boolean }> = [
    { provider: "whop", weight: 100, checkout_url: "https://buy.paddle.com/live-rail", active: true },
  ],
) {
  const consents = [
    { id: "c1", kind: "C1_data_accuracy", decision: "given", product_id: PID, supersedes: null },
    { id: "c2", kind: "C2_release_approval", decision: "given", product_id: PID, supersedes: null, document_sha256: RELEASE_SHA },
    { id: "c3", kind: "C3_revenue_split", decision: "given", product_id: PID, supersedes: null },
  ];
  return {
    from: (table: string) => {
      if (table === "products") {
        const chain = {
          eq: () => chain,
          maybeSingle: async () => ({
            data: { id: PID, store_product_id: "store_book_1", creator_id: OWNER_ID, release_sha256: RELEASE_SHA, price_usd: "39.00", checkout_mode: checkoutMode, creators: { handle: "duane" } },
            error: null,
          }),
        };
        return { select: () => chain };
      }
      if (table === "consents") {
        return {
          select: () => ({
            eq: () => ({
              in: async () => ({ data: consents, error: null, count: consents.length }),
            }),
          }),
        };
      }
      if (table === "product_rails") {
        return {
          select: () => ({
            eq: () => ({
              order: async () => ({ data: rails, error: null }),
            }),
          }),
        };
      }
      return {};
    },
  };
}

launchedLiveSwitch();

describe("billing/checkout unavailable rail + staging runtime guards", () => {
  beforeEach(() => {
    adminModule.mockAdminClient = makeAdminClient();
    registryOverride.sandboxCheckoutEnabled = undefined;
    vi.mocked(MatrixRouter.getNextProvider).mockReset();
    vi.mocked(MatrixRouter.getNextProvider).mockResolvedValue("whop");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("returns 503 rail_misconfigured with registry Retry-After, a generic body, and a log when selected rail has no checkout_url", async () => {
    vi.stubEnv("VERCEL_ENV", "production");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // Router resolves to a provider not in the filtered rails list, so rail?.checkout_url is missing.
      vi.mocked(MatrixRouter.getNextProvider).mockResolvedValueOnce("creem");

      const res = await GET(new NextRequest(CHECKOUT_URL));
      expect(res.status).toBe(503);
      expect(res.headers.get("location")).toBeNull();
      expect(res.headers.get("retry-after")).toBe(String(GLOBAL.payments.checkout_no_rail_retry_after_seconds));
      const body = await res.json();
      expect(body).toMatchObject({ ok: false, code: "rail_misconfigured" });
      expect(JSON.stringify(body)).not.toContain("creem");
      expect(JSON.stringify(body)).not.toContain("paddle");
      const misconfiguredLogs = errorSpy.mock.calls.filter((args: unknown[]) => String(args[0]).includes("answering 503 rail_misconfigured"));
      expect(misconfiguredLogs).toHaveLength(1);
      // Operators are paged through Sentry, not only the console: the tag is what the alert rule matches on.
      expect(sentry.captureException).toHaveBeenCalledTimes(1);
      const [reported, options] = sentry.captureException.mock.calls[0] as [Error, { tags: Record<string, string> }];
      expect(reported).toBeInstanceOf(Error);
      expect(reported.message).toContain("creem");
      expect(options.tags).toEqual({ surface: "checkout_route", reason: "rail_misconfigured" });
    } finally {
      errorSpy.mockRestore();
      sentry.captureException.mockClear();
    }
  });

  it("bookingAllowed refuses sandbox on VERCEL_ENV=\"staging\" (production by the guard) — refuses sandbox checkout_mode with 403", async () => {
    vi.stubEnv("VERCEL_ENV", "staging");
    vi.stubEnv("NODE_ENV", "test");
    registryOverride.sandboxCheckoutEnabled = true;
    adminModule.mockAdminClient = makeAdminClient("sandbox", [
      { provider: "whop", weight: 100, checkout_url: "https://sandbox-api.polar.sh/v1/checkout-links/x/redirect", active: true },
    ]);

    const res = await GET(new NextRequest(CHECKOUT_URL));
    expect(res.status).toBe(403);
    expect(res.headers.get("location")).toBeNull();
  });

  it("bookingAllowed refuses sandbox on VERCEL_ENV=\"staging\" (production by the guard) — rejects sandbox rail URL with 500 even when sandbox_checkout_enabled=true", async () => {
    vi.stubEnv("VERCEL_ENV", "staging");
    vi.stubEnv("NODE_ENV", "test");
    registryOverride.sandboxCheckoutEnabled = true;
    adminModule.mockAdminClient = makeAdminClient("live", [
      { provider: "whop", weight: 100, checkout_url: "https://sandbox-api.polar.sh/v1/checkout-links/x/redirect", active: true },
    ]);

    const res = await GET(new NextRequest(CHECKOUT_URL));
    expect(res.status).toBe(500);
    expect(res.headers.get("location")).toBeNull();
    expect(await res.json()).toEqual({ ok: false, error: "Checkout is not configured" });
  });
});
