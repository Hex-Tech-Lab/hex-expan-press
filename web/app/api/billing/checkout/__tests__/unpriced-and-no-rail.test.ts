// Fail-closed checkout contracts for a product with no price (409) and a product with no active payment rail (503 + Retry-After).
// Neither path may write an order or label a provider: the router is never asked to pick a rail on either path.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { launchedLiveSwitch } from "./support/live_switch";
import { NextRequest } from "next/server";
import { GET } from "../route";
import { MatrixRouter } from "../../../../../../src/infrastructure/matrix_router/matrix_router";
import { GLOBAL } from "../../../../../../payments/src/settings_registry";

const adminModule = vi.hoisted(() => ({
  mockAdminClient: null as unknown,
}));

const site = vi.hoisted(() => ({ deliveryGaps: vi.fn((): string[] => []) }));
vi.mock("../../../../../../payments/src/delivery_gaps", () => site);

vi.mock("../../../../../../payments/src/supabase_admin", () => ({
  getSupabaseAdmin: vi.fn(async () => (await import("./support/terms_row")).withTermsRow(adminModule.mockAdminClient)),
}));

vi.mock("../../../../../../src/infrastructure/matrix_router/matrix_router", () => ({
  MatrixRouter: { getNextProvider: vi.fn().mockResolvedValue("whop") },
}));

vi.mock("../../../../../../payments/config/routing.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../../../payments/config/routing.ts")>();
  return { ...actual, PAYMENT_ROUTING: { ...actual.PAYMENT_ROUTING, kyc_passed: { ...actual.PAYMENT_ROUTING.kyc_passed, whop: true } } };
});

vi.mock("../../../../../../payments/src/settings_registry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../../../payments/src/settings_registry")>();
  const { providerInMode } = await import("./support/provider_in_mode");
  return {
    ...actual,
    paymentProviderSetting: (name: string) => {
      const real = actual.paymentProviderSetting(name);
      return name === "whop" ? providerInMode(name, real, "live") : real;
    },
  };
});

// The fault reporter sends to @sentry/node. The spy lets the test assert the Sentry event for a refused buyer.
const nodeSentry = vi.hoisted(() => ({ captureException: vi.fn() }));
vi.mock("@sentry/node", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@sentry/node")>()),
  captureException: nodeSentry.captureException,
}));

const PID = "57596c19-c550-4bde-b17a-e87b86d005c5";
const OWNER_ID = "c0a80101-0000-4000-8000-000000000001";
const RELEASE_SHA = "a".repeat(64);
const CHECKOUT_URL = `http://localhost:3000/api/billing/checkout?product=${PID}`;

type Product = { id: string; store_product_id: string; creators: { handle: string }; creator_id: string; release_sha256: string; checkout_mode: string; price_usd?: unknown };

function givenConsents() {
  return [
    { id: "c1", kind: "C1_data_accuracy", decision: "given", product_id: PID, supersedes: null },
    { id: "c2", kind: "C2_release_approval", decision: "given", product_id: PID, supersedes: null, document_sha256: RELEASE_SHA },
    { id: "c3", kind: "C3_revenue_split", decision: "given", product_id: PID, supersedes: null },
  ];
}

// Every table the route touches is recorded, so a test can prove no order or other write table was reached.
let touched: string[] = [];

function adminClient(product: Product, rails: Array<Record<string, unknown>>) {
  return {
    from: (table: string) => {
      touched.push(table);
      if (table === "products") {
        return {
          select: () => ({
            eq: () => ({ maybeSingle: async () => ({ data: product, error: null }) }),
          }),
        };
      }
      if (table === "consents") {
        const consents = givenConsents();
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
            eq: () => ({ order: async () => ({ data: rails, error: null }) }),
          }),
        };
      }
      // Any other table (an orders insert, for example) has no method here and would throw, failing the test.
      return {};
    },
  };
}

const livePaddleRail = [{ provider: "whop", weight: 100, checkout_url: "https://buy.paddle.com/live-rail", active: true }];

function request(): NextRequest {
  return new NextRequest(CHECKOUT_URL);
}

beforeEach(() => {
  adminModule.mockAdminClient = null;
  touched = [];
  vi.mocked(MatrixRouter.getNextProvider).mockReset();
  vi.mocked(MatrixRouter.getNextProvider).mockResolvedValue("whop");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

launchedLiveSwitch();

describe("billing/checkout: product with no price fails closed with 409 Conflict", () => {
  it.each([
    ["null", null],
    ["blank string", "   "],
    ["non-numeric string", "free"],
  ])("price_usd %s: 409 product_unpriced, no redirect, consents and rails never read", async (_label, price) => {
    adminModule.mockAdminClient = adminClient({ id: PID, store_product_id: "store_book_1", creator_id: OWNER_ID, release_sha256: RELEASE_SHA, checkout_mode: "live", price_usd: price, creators: { handle: "duane" } }, livePaddleRail);
    const res = await GET(request());
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ ok: false, code: "product_unpriced" });
    expect(res.headers.get("location")).toBeNull();
    expect(MatrixRouter.getNextProvider).not.toHaveBeenCalled();
    expect(touched).toEqual(["products"]);
  });

  it("reports the refused unpriced product to Sentry at warning level, with the billing.checkout area and the product_unpriced path", async () => {
    nodeSentry.captureException.mockClear();
    adminModule.mockAdminClient = adminClient({ id: PID, store_product_id: "store_book_1", creator_id: OWNER_ID, release_sha256: RELEASE_SHA, checkout_mode: "live", price_usd: null, creators: { handle: "duane" } }, livePaddleRail);
    const res = await GET(request());
    expect(res.status).toBe(409);
    expect(nodeSentry.captureException).toHaveBeenCalledTimes(1);
    const [reported, options] = nodeSentry.captureException.mock.calls[0] as [Error, { level: string; tags: Record<string, string> }];
    expect(reported).toBeInstanceOf(Error);
    expect(options).toMatchObject({ level: "warning", tags: { area: "billing.checkout", path: "product_unpriced" } });
  });

  it("a set price still reaches the rail (control: the 409 is the price gate, not a blanket refusal)", async () => {
    adminModule.mockAdminClient = adminClient({ id: PID, store_product_id: "store_book_1", creator_id: OWNER_ID, release_sha256: RELEASE_SHA, checkout_mode: "live", price_usd: "39.00", creators: { handle: "duane" } }, livePaddleRail);
    const res = await GET(request());
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("https://buy.paddle.com/live-rail");
  });
});

describe("billing/checkout: a site that could not book the sale or send the book takes no money", () => {
  it("503 with Retry-After before any provider, and one error that names the gap", async () => {
    nodeSentry.captureException.mockClear();
    site.deliveryGaps.mockReturnValueOnce(["DUB_API_KEY is not set", "RESEND_API_KEY is not set"]);
    adminModule.mockAdminClient = adminClient({ id: PID, store_product_id: "store_book_1", creator_id: OWNER_ID, release_sha256: RELEASE_SHA, checkout_mode: "live", price_usd: "39.00", creators: { handle: "duane" } }, livePaddleRail);
    const res = await GET(request());
    expect(res.status).toBe(503);
    expect(JSON.stringify(await res.json())).not.toContain("_KEY");
    expect(res.headers.get("retry-after")).toBe(String(GLOBAL.payments.checkout_db_retry_after_seconds));
    expect(res.headers.get("location")).toBeNull();
    expect(MatrixRouter.getNextProvider).not.toHaveBeenCalled();
    expect(touched).toEqual(["products", "consents", "product_rails"]);
    expect(nodeSentry.captureException).toHaveBeenCalledTimes(1);
    const [reported, options] = nodeSentry.captureException.mock.calls[0] as [Error, { level: string; tags: Record<string, string> }];
    expect(reported.message).toContain("DUB_API_KEY is not set; RESEND_API_KEY is not set");
    expect(options).toMatchObject({ level: "error", tags: { area: "billing.checkout", path: "delivery_not_ready" } });
  });
});

describe("billing/checkout: a book that is not for sale keeps its own answer on such a site", () => {
  it.each([
    ["no price", { price_usd: null }, livePaddleRail, 409, "product_unpriced"],
    ["no way to pay", { price_usd: "39.00" }, [], 503, "no_active_rail"],
    ["a way to pay that the routing does not use", { price_usd: "39.00" }, [{ ...livePaddleRail[0], provider: "creem" }], 503, "no_active_rail"],
  ] as const)("%s", async (_name, change, rails, status, code) => {
    site.deliveryGaps.mockClear();
    adminModule.mockAdminClient = adminClient({ id: PID, store_product_id: "store_book_1", creator_id: OWNER_ID, release_sha256: RELEASE_SHA, checkout_mode: "live", creators: { handle: "duane" }, ...change }, [...rails]);
    const res = await GET(request());
    expect(res.status).toBe(status);
    expect(await res.json()).toMatchObject({ code });
    expect(site.deliveryGaps).not.toHaveBeenCalled();
  });
});

describe("billing/checkout: no active payment rail fails closed with 503 and Retry-After", () => {
  it("no rail rows: 503 no_active_rail with Retry-After from the registry, no redirect, router never asked", async () => {
    adminModule.mockAdminClient = adminClient({ id: PID, store_product_id: "store_book_1", creator_id: OWNER_ID, release_sha256: RELEASE_SHA, checkout_mode: "live", price_usd: "39.00", creators: { handle: "duane" } }, []);
    const res = await GET(request());
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ ok: false, code: "no_active_rail" });
    expect(res.headers.get("retry-after")).toBe(String(GLOBAL.payments.checkout_no_rail_retry_after_seconds));
    expect(res.headers.get("location")).toBeNull();
    expect(MatrixRouter.getNextProvider).not.toHaveBeenCalled();
  });

  it("only inactive rail rows: same 503, and no order or provider table is written", async () => {
    adminModule.mockAdminClient = adminClient(
      { id: PID, store_product_id: "store_book_1", creator_id: OWNER_ID, release_sha256: RELEASE_SHA, checkout_mode: "live", price_usd: "39.00", creators: { handle: "duane" } },
      [{ provider: "whop", weight: 100, checkout_url: "https://buy.paddle.com/live-rail", active: false }],
    );
    const res = await GET(request());
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe(String(GLOBAL.payments.checkout_no_rail_retry_after_seconds));
    expect(res.headers.get("location")).toBeNull();
    // Only the read tables. No orders, sales or provider-labelled write table is reached on this path.
    expect(touched).toEqual(["products", "consents", "product_rails"]);
  });

  it("the Retry-After value is the registry setting (positive integer, within the registry limit)", () => {
    const seconds = GLOBAL.payments.checkout_no_rail_retry_after_seconds;
    expect(Number.isInteger(seconds)).toBe(true);
    expect(seconds).toBeGreaterThanOrEqual(1);
    expect(seconds).toBeLessThanOrEqual(600);
  });
});
