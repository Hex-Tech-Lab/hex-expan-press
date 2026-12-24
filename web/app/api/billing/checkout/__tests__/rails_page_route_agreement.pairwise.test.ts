// Agreement test (KYC P1, mor-label-shared-resolver): the checkout page and the checkout route must agree on the rails.
// For each rail count in {0, 1, 2} the same product_rails rows feed the REAL route GET and the REAL storefront
// fetchCheckoutProduct, then the page's decision (checkoutRailView, the one buyer rule) is compared with the route's outcome.
// Model: docs/testing/pairwise/checkout_rails_resolver.model.txt (rails axis). Oracle written from the specification.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { launchedLiveSwitch } from "./support/live_switch";
import { NextRequest } from "next/server";
import { GET } from "../route";
import { MatrixRouter } from "../../../../../../src/infrastructure/matrix_router/matrix_router";
import { fetchCheckoutProduct } from "../../../../../src/components/storefront/storefront";
import { checkoutRailView } from "../../../../../src/lib/checkout-rails";
import { routedRails } from "../../../../../../payments/src/checkout_routes";
import { railProblem } from "../bookable-rail";
import { GLOBAL } from "../../../../../../payments/src/settings_registry";

vi.mock("server-only", () => ({}));

// The routing's primary and fallback, and which providers have live credentials.
const world = vi.hoisted(() => ({ single: { primary: "whop", fallback: null as string | null }, credentials: ["whop"] }));

// Creem is off by default (Paddle-only launch). The two-rail case needs two usable rails, so this test switches Creem on for
// both the route and the storefront read. Everything else in the registry is the real one.
vi.mock("../../../../../../payments/config/routing.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../../../payments/config/routing.ts")>();
  return {
    ...actual,
    PHASE1_PROVIDERS: ["whop", "creem"],
    PAYMENT_PROVIDER_SWITCHES: { ...actual.PAYMENT_PROVIDER_SWITCHES, creem: { enabled: true } },
    PAYMENT_ROUTING: {
      ...actual.PAYMENT_ROUTING,
      kyc_passed: { ...actual.PAYMENT_ROUTING.kyc_passed, whop: true, creem: true, paddle: true },
      get single() {
        return world.single;
      },
    },
  };
});

vi.mock("../../../../../../payments/src/settings_registry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../../../payments/src/settings_registry")>();
  const { providerInMode } = await import("./support/provider_in_mode");
  return {
    ...actual,
    isEnabledPaymentProvider: (name: string) => name === "whop" || name === "creem",
    paymentProviderSetting: (name: string) => {
      const real = actual.paymentProviderSetting(name);
      return world.credentials.includes(name) ? providerInMode(name, real, "live") : real && { ...real, provider_mode: "live", secret_env: "UNNAMED_WEBHOOK_SECRET" };
    },
  };
});

const adminModule = vi.hoisted(() => ({ mockAdminClient: null as unknown }));

vi.mock("../../../../../../payments/src/supabase_admin", () => ({
  getSupabaseAdmin: vi.fn(async () => (await import("./support/terms_row")).withTermsRow(adminModule.mockAdminClient)),
}));

vi.mock("../../../../../../src/infrastructure/matrix_router/matrix_router", () => ({
  MatrixRouter: { getNextProvider: vi.fn().mockResolvedValue("whop") },
}));

const PID = "57596c19-c550-4bde-b17a-e87b86d005c5";
const OWNER_ID = "c0a80101-0000-4000-8000-000000000001";
const RELEASE_SHA = "a".repeat(64);
const PADDLE_URL = "https://buy.paddle.com/live-rail";
const CREEM_URL = "https://buy.creem.io/live-rail-2";

type RailCount = "zero" | "one" | "two";
const RAIL_COUNTS: RailCount[] = ["zero", "one", "two"];

/** The same product_rails rows the database would hold for each count. Two rails: paddle (weight 100) then creem (50). */
function railRows(count: RailCount) {
  if (count === "zero") return [];
  const paddle = { provider: "whop", weight: 100, checkout_url: PADDLE_URL, active: true };
  if (count === "one") return [paddle];
  return [paddle, { provider: "creem", weight: 50, checkout_url: CREEM_URL, active: true }];
}

function givenConsents() {
  return [
    { id: "c1", kind: "C1_data_accuracy", decision: "given", product_id: PID, supersedes: null },
    { id: "c2", kind: "C2_release_approval", decision: "given", product_id: PID, supersedes: null, document_sha256: RELEASE_SHA },
    { id: "c3", kind: "C3_revenue_split", decision: "given", product_id: PID, supersedes: null },
  ];
}

/** One Supabase client for both readers: the route (products, consents, product_rails) and storefront (products with creators). */
function clientFor(count: RailCount) {
  const product = {
    id: PID,
    store_product_id: "prod_live_1",
    slug: "book",
    title: "Book",
    price_usd: "39.00",
    currency: "USD",
    creator_id: OWNER_ID,
    release_sha256: RELEASE_SHA,
    checkout_mode: "live",
    paddle_price_id: null,
    creators: { handle: "ada", display_name: "Ada", is_house: false },
  };
  const rails = railRows(count);
  return {
    from: (table: string) => {
      if (table === "products") {
        return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: product, error: null }) }) }) };
      }
      if (table === "consents") {
        const consents = givenConsents();
        return { select: () => ({ eq: () => ({ in: async () => ({ data: consents, error: null, count: consents.length }) }) }) };
      }
      if (table === "product_rails") {
        return { select: () => ({ eq: () => ({ order: async () => ({ data: rails, error: null }) }) }) };
      }
      return {};
    },
  };
}

beforeEach(() => {
  vi.mocked(MatrixRouter.getNextProvider).mockReset();
  vi.mocked(MatrixRouter.getNextProvider).mockResolvedValue("whop");
  Object.assign(world, { single: { primary: "whop", fallback: null }, credentials: ["whop"] });
});

launchedLiveSwitch();

describe("checkout page and route agree on rails (PICT rails axis: zero, one, two)", () => {
  it.each(RAIL_COUNTS.map((c) => [c] as const))("rails=%s: the page's buy decision matches the route's outcome", async (count) => {
    adminModule.mockAdminClient = clientFor(count);

    // Route side: the real GET answers the buy request.
    const res = await GET(new NextRequest(`http://localhost:3000/api/billing/checkout?product=${PID}`));

    // Page side: the real storefront read, then the one buyer rule the page uses.
    const found = await fetchCheckoutProduct(PID);
    expect(found).not.toBeNull();
    const page = checkoutRailView(found!.product, found!.usableRails);

    if (count === "zero") {
      // Coming soon on the page, and the route refuses with 503 no_active_rail, never a redirect.
      expect(page).toEqual({ purchasable: false, merchantOfRecordProvider: null });
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ code: "no_active_rail" });
      expect(res.headers.get("location")).toBeNull();
      expect(res.headers.get("retry-after")).toBe(String(GLOBAL.payments.checkout_no_rail_retry_after_seconds));
    } else if (count === "one") {
      // Buy form, merchant of record named, and the route redirects to that one rail.
      expect(page).toEqual({ purchasable: true, merchantOfRecordProvider: "whop" });
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe(PADDLE_URL);
    } else {
      // Buy form (POST fallback), no merchant of record, and the route still redirects to one of the usable rails.
      expect(page).toEqual({ purchasable: true, merchantOfRecordProvider: null });
      expect(res.status).toBe(302);
      // MatrixRouter is mocked to pick whop, so the redirect must be exactly the whop rail (not creem).
      expect(res.headers.get("location")).toBe(PADDLE_URL);
    }
  });
});

// Audit F213-01: the page dropped a provider without credentials, but the route still offered it to the router, which picked it and
// refused every buyer. Every combination of which provider comes first, whether the routing has a fallback, and which providers have
// credentials. Without a fallback the other provider is never charged, so the page must not offer or count it.
describe("checkout page and route agree when a provider has no credentials for this sale", () => {
  const providers = ["whop", "creem"];
  const cases = providers.flatMap((primary) => [["whop", "creem"], ["whop"], ["creem"], []].flatMap((credentials) =>
      [true, false].map((withFallback) => ({ primary, withFallback, credentials }))));

  it.each(cases)("$primary first, fallback $withFallback, credentials for $credentials", async ({ primary, withFallback, credentials }) => {
    const fallback = providers.find((name) => name !== primary)!;
    Object.assign(world, { single: { primary, fallback: withFallback ? fallback : null }, credentials });
    const canCharge = [primary, ...(withFallback ? [fallback] : [])].filter((name) => credentials.includes(name));
    // The real router's rule while nothing is marked down: the highest weight wins, and the fallback has weight 0.
    vi.mocked(MatrixRouter.getNextProvider).mockImplementation(async (_namespace, _id, routes) => [...routes].sort((a, b) => b.weight - a.weight)[0]!.provider);
    adminModule.mockAdminClient = clientFor("two");

    const res = await GET(new NextRequest(`http://localhost:3000/api/billing/checkout?product=${PID}`));
    const found = await fetchCheckoutProduct(PID);
    const page = checkoutRailView(found!.product, routedRails(found!.usableRails).filter((rail) => railProblem("localhost", "live", rail) === null));

    expect(page.purchasable).toBe(canCharge.length > 0);
    expect(res.status).toBe(canCharge.length > 0 ? 302 : 503);
    const [charged] = canCharge;
    if (charged === undefined) return;
    expect(res.headers.get("location")).toContain(charged === "whop" ? PADDLE_URL : CREEM_URL);
    // The page names a provider only when one is left, and then it is the one that is charged.
    expect(page.merchantOfRecordProvider).toBe(canCharge.length === 1 ? charged : null);
  });
});
