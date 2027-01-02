// pay-test.expanpress.com is the sandbox and KYC checkout origin (ADR 0061 amendment, PR #172) and shares this handler with
// pay.expanpress.com. On pay-test the handler must refuse a live product and a rail whose provider is not in sandbox mode, before any
// redirect or order. pay.expanpress.com keeps its existing behaviour.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET, HEAD } from "../route";
import { checkoutUrlProblem } from "../checkout-helpers";
import { SANDBOX_CHECKOUT_HOST, checkoutRequestHost, pageRequestHost, sandboxOriginProblem } from "../sandbox-origin";
import { routeTestProvider } from "./support/test_routing";

const adminModule = vi.hoisted(() => ({ mockAdminClient: null as unknown }));
const providerMode = vi.hoisted(() => ({ whop: "sandbox" as "sandbox" | "live" | null, paddle: "sandbox" as "sandbox" | "live" | null }));

// These cases imitate a live site without its mail and lock settings. What happens without them: payments/test/delivery_gaps.test.ts.
vi.mock("../../../../../../payments/src/delivery_gaps", () => ({ deliveryGaps: () => [] }));

vi.mock("../../../../../../payments/src/supabase_admin", () => ({
  getSupabaseAdmin: vi.fn(async () => (await import("./support/terms_row")).withTermsRow(adminModule.mockAdminClient)),
}));

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
const nodeSentry = vi.hoisted(() => ({ captureException: vi.fn() }));
vi.mock("@sentry/node", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@sentry/node")>()),
  captureException: nodeSentry.captureException,
}));

vi.mock("../../../../../../src/infrastructure/matrix_router/matrix_router", () => ({
  MatrixRouter: { getNextProvider: vi.fn().mockResolvedValue("whop") },
}));

// Test world: whop is the single routed primary and is switched on (support/test_routing.ts); production config is unchanged.
vi.mock("../../../../../../payments/config/routing.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../../../payments/config/routing.ts")>();
  const { testRoutingConfig } = await import("./support/test_routing");
  return testRoutingConfig(actual);
});

vi.mock("../../../../../../payments/src/settings_registry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../../../payments/src/settings_registry")>();
  const { providerInMode } = await import("./support/provider_in_mode");
  return {
    ...actual,
    isEnabledPaymentProvider: (name: string) => name === "whop" || actual.isEnabledPaymentProvider(name),
    paymentProviderSetting: (name: string) => {
      const real = actual.paymentProviderSetting(name);
      if (name !== "whop" && name !== "paddle") return real;
      const mode = (name === "whop" ? providerMode.whop : providerMode.paddle) ?? undefined;
      return mode ? providerInMode(name, real, mode) : { route: name, ...real, provider_mode: undefined };
    },
  };
});

routeTestProvider("whop");

const PID = "57596c19-c550-4bde-b17a-e87b86d005c5";
const OWNER_ID = "c0a80101-0000-4000-8000-000000000001";
const RELEASE_SHA = "a".repeat(64);
const SANDBOX_REF = "testref0000000000000";
const SANDBOX_URL = "https://sandbox.whop.com/checkout/plan_sandbox";
const LIVE_URL = "https://whop.com/checkout/plan_live";

let touched: string[] = [];

function adminClient(checkoutMode: "live" | "sandbox", checkoutUrl: string) {
  const product = { id: PID, store_product_id: "store_book_1", creator_id: OWNER_ID, release_sha256: RELEASE_SHA, checkout_mode: checkoutMode, price_usd: "39.00", creators: { handle: "duane" } };
  const consents = [
    { id: "c1", kind: "C1_data_accuracy", decision: "given", product_id: PID, supersedes: null },
    { id: "c2", kind: "C2_release_approval", decision: "given", product_id: PID, supersedes: null, document_sha256: RELEASE_SHA },
    { id: "c3", kind: "C3_revenue_split", decision: "given", product_id: PID, supersedes: null },
  ];
  const rails = [{ provider: "whop", weight: 100, checkout_url: checkoutUrl, active: true }];
  return {
    from: (table: string) => {
      touched.push(table);
      if (table === "products") {
        return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: product, error: null }) }) }) };
      }
      if (table === "consents") {
        return { select: () => ({ eq: () => ({ in: async () => ({ data: consents, error: null, count: consents.length }) }) }) };
      }
      if (table === "product_rails") {
        return { select: () => ({ eq: () => ({ order: async () => ({ data: rails, error: null }) }) }) };
      }
      return {};
    },
  };
}

function checkoutRequest(host: string, headers: Record<string, string> = {}): NextRequest {
  return new NextRequest(`https://${host}/api/billing/checkout?product=${PID}`, { headers });
}

beforeEach(() => {
  touched = [];
  providerMode.whop = "sandbox";
  nodeSentry.captureException.mockClear();
  // Both booking switches on, on a non-production deployment wired to the sandbox database (S2 with I1, and S3), so every refusal
  // below comes from the sandbox-origin gate and not from a switch.
  vi.stubEnv("PAYMENTS_SANDBOX_CHECKOUT_ENABLED", "true");
  vi.stubEnv("PAYMENTS_LIVE_BOOKING_ENABLED", "true");
  vi.stubEnv("PAYMENTS_SANDBOX_DATABASE_REF", SANDBOX_REF);
  vi.stubEnv("SUPABASE_URL", `https://${SANDBOX_REF}.supabase.co`);
  vi.stubEnv("VERCEL_ENV", "preview");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function expectSandboxRefusal(res: Response, code: string) {
  expect(res.status).toBe(403);
  expect(res.headers.get("location")).toBeNull();
  expect(touched).not.toContain("orders");
  expect(nodeSentry.captureException).toHaveBeenCalledWith(
    expect.any(Error),
    expect.objectContaining({ level: "error", tags: expect.objectContaining({ area: "billing.checkout", path: code }) }),
  );
}

describe("checkout on the sandbox origin (pay-test) takes sandbox checkouts only", () => {
  it("refuses a live product with 403 live_product_on_sandbox_origin before reading its rails", async () => {
    adminModule.mockAdminClient = adminClient("live", LIVE_URL);
    const res = await GET(checkoutRequest(SANDBOX_CHECKOUT_HOST));
    expectSandboxRefusal(res, "live_product_on_sandbox_origin");
    expect(await res.json()).toMatchObject({ ok: false, code: "live_product_on_sandbox_origin" });
    expect(touched).not.toContain("product_rails");
  });

  it("refuses a live product on the trailing-dot form of the host", async () => {
    adminModule.mockAdminClient = adminClient("live", LIVE_URL);
    const res = await GET(checkoutRequest(`${SANDBOX_CHECKOUT_HOST}.`));
    expectSandboxRefusal(res, "live_product_on_sandbox_origin");
  });

  it("refuses a live product on HEAD too", async () => {
    adminModule.mockAdminClient = adminClient("live", LIVE_URL);
    const res = await HEAD(checkoutRequest(SANDBOX_CHECKOUT_HOST));
    expect(res.status).toBe(403);
    expect(res.headers.get("location")).toBeNull();
  });

  it("refuses a sandbox product routed to a provider in live mode (403 live_provider_on_sandbox_origin)", async () => {
    providerMode.whop = "live";
    adminModule.mockAdminClient = adminClient("sandbox", SANDBOX_URL);
    const res = await GET(checkoutRequest(SANDBOX_CHECKOUT_HOST));
    expectSandboxRefusal(res, "live_provider_on_sandbox_origin");
    expect(await res.json()).toMatchObject({ ok: false, code: "live_provider_on_sandbox_origin" });
  });

  it("refuses a sandbox product whose provider has no provider_mode (fail closed)", async () => {
    providerMode.whop = null;
    adminModule.mockAdminClient = adminClient("sandbox", SANDBOX_URL);
    const res = await GET(checkoutRequest(SANDBOX_CHECKOUT_HOST));
    expectSandboxRefusal(res, "live_provider_on_sandbox_origin");
  });

  it("refuses a sandbox product whose rail points at a live checkout URL with the specific 403, not a generic 500 (cubic, PR 174)", async () => {
    adminModule.mockAdminClient = adminClient("sandbox", LIVE_URL);
    const res = await GET(checkoutRequest(SANDBOX_CHECKOUT_HOST));
    expectSandboxRefusal(res, "live_checkout_url_on_sandbox_origin");
  });

  it("keeps the generic 500 for the same malformed rail on the live origin", async () => {
    adminModule.mockAdminClient = adminClient("sandbox", LIVE_URL);
    const res = await GET(checkoutRequest("pay.expanpress.com"));
    expect(res.status).toBe(500);
    expect(res.headers.get("location")).toBeNull();
  });

  it("refuses a live product when the URL host disagrees but Host or x-forwarded-host names pay-test (fails closed)", async () => {
    adminModule.mockAdminClient = adminClient("live", LIVE_URL);
    const forged: Record<string, string>[] = [{ host: SANDBOX_CHECKOUT_HOST }, { "x-forwarded-host": `${SANDBOX_CHECKOUT_HOST.toUpperCase()}.:443` }];
    for (const headers of forged) {
      nodeSentry.captureException.mockClear();
      touched = [];
      const res = await GET(checkoutRequest("pay.expanpress.com", headers));
      expectSandboxRefusal(res, "live_product_on_sandbox_origin");
    }
  });

  it("refuses a sandbox-looking live store URL on pay-test: the rail must be on the provider's own sandbox host", async () => {
    // checkoutUrlProblem reads words in the URL, so these live-store URLs pass it as sandbox. The pay-test gate refuses them.
    for (const url of ["https://whop.com/test/checkout/plan_live", "https://sandbox-books.whop.com/checkout/plan_live", "https://test.whop.com.evil.example/checkout"]) {
      expect(checkoutUrlProblem(url, "sandbox"), url).toBeNull();
      nodeSentry.captureException.mockClear();
      touched = [];
      adminModule.mockAdminClient = adminClient("sandbox", url);
      const res = await GET(checkoutRequest(SANDBOX_CHECKOUT_HOST));
      expectSandboxRefusal(res, "live_checkout_url_on_sandbox_origin");
    }
  });

  // Review (PR 174): the host-only allowlist accepted these. The route must refuse them whole: 403, no redirect, no order.
  it.each([
    { label: "HTTP", url: "http://sandbox.whop.com/checkout/plan_x" },
    { label: "nonstandard port", url: "https://sandbox.whop.com:444/checkout/plan_x" },
  ])("refuses a $label sandbox checkout URL on pay-test", async ({ url }) => {
    adminModule.mockAdminClient = adminClient("sandbox", url);
    const res = await GET(checkoutRequest(SANDBOX_CHECKOUT_HOST));
    expectSandboxRefusal(res, "live_checkout_url_on_sandbox_origin");
  });

  it("serves a sandbox product on a sandbox-mode provider with a sandbox rail (302 to the sandbox checkout)", async () => {
    adminModule.mockAdminClient = adminClient("sandbox", SANDBOX_URL);
    const res = await GET(checkoutRequest(SANDBOX_CHECKOUT_HOST));
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(SANDBOX_URL);
  });
});

describe("checkout on the live origin (pay) is unchanged by the sandbox-origin gate", () => {
  it("serves a live product on a live-mode provider (302 to the live checkout)", async () => {
    providerMode.whop = "live";
    vi.stubEnv("VERCEL_ENV", "production");
    adminModule.mockAdminClient = adminClient("live", LIVE_URL);
    const res = await GET(checkoutRequest("pay.expanpress.com"));
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(LIVE_URL);
  });
});

describe("sandboxOriginProblem", () => {
  it("is null for any host other than the sandbox origin", () => {
    expect(sandboxOriginProblem("pay.expanpress.com", "live", "whop")).toBeNull();
    expect(sandboxOriginProblem("evil-pay-test.expanpress.com", "live")).toBeNull();
  });

  it("refuses every non-sandbox mode on the sandbox origin, including a missing one", () => {
    for (const mode of ["live", "gated", null, undefined, "Sandbox"]) {
      expect(sandboxOriginProblem(SANDBOX_CHECKOUT_HOST, mode)).toBe("live_product_on_sandbox_origin");
    }
  });

  it("checks the provider only once one is given", () => {
    providerMode.whop = "live";
    expect(sandboxOriginProblem(SANDBOX_CHECKOUT_HOST, "sandbox")).toBeNull();
    expect(sandboxOriginProblem(SANDBOX_CHECKOUT_HOST, "sandbox", "whop")).toBe("live_provider_on_sandbox_origin");
    expect(sandboxOriginProblem(SANDBOX_CHECKOUT_HOST, "sandbox", "no-such-provider")).toBe("live_provider_on_sandbox_origin");
  });

  it("checks the rail URL against the provider's own sandbox checkout hosts", () => {
    providerMode.whop = "sandbox";
    expect(sandboxOriginProblem(SANDBOX_CHECKOUT_HOST, "sandbox", "whop", "https://sandbox.whop.com/checkout/plan_x")).toBeNull();
    expect(sandboxOriginProblem(SANDBOX_CHECKOUT_HOST, "sandbox", "whop", "https://SANDBOX.whop.com./checkout/plan_x")).toBeNull();
    expect(sandboxOriginProblem(SANDBOX_CHECKOUT_HOST, "sandbox", "whop", "https://whop.com/checkout/plan_x")).toBe("live_checkout_url_on_sandbox_origin");
    expect(sandboxOriginProblem(SANDBOX_CHECKOUT_HOST, "sandbox", "whop", "not a url")).toBe("live_checkout_url_on_sandbox_origin");
    expect(sandboxOriginProblem("pay.expanpress.com", "live", "whop", "https://whop.com/checkout/plan_x")).toBeNull();
  });

  it("requires https on the default port: insecure scheme, a nonstandard port and userinfo tricks are refused", () => {
    providerMode.whop = "sandbox";
    for (const url of [
      "http://sandbox.whop.com/checkout/plan_x",
      "https://sandbox.whop.com:444/checkout/plan_x",
      "https://sandbox.whop.com.evil.example/checkout/plan_x",
      "https://sandbox-books.whop.com/checkout/plan_x",
      "https://sandbox.whop.com@evil.example/checkout/plan_x",
    ]) {
      expect(sandboxOriginProblem(SANDBOX_CHECKOUT_HOST, "sandbox", "whop", url), url).toBe("live_checkout_url_on_sandbox_origin");
    }
  });

  it("accepts an explicit default port, since WHATWG URL normalises :443 to the default", () => {
    providerMode.whop = "sandbox";
    expect(sandboxOriginProblem(SANDBOX_CHECKOUT_HOST, "sandbox", "whop", "https://sandbox.whop.com:443/checkout/plan_x")).toBeNull();
  });
});

describe("checkoutRequestHost", () => {
  const at = (host: string, headers: Record<string, string> = {}) => checkoutRequestHost(checkoutRequest(host, headers));
  it("normalises case, port and trailing dot", () => {
    expect(at("PAY-TEST.expanpress.com.")).toBe(SANDBOX_CHECKOUT_HOST);
    expect(at("pay.expanpress.com")).toBe("pay.expanpress.com");
  });
  it("is pay-test when any of the URL, Host or x-forwarded-host names it, so a disagreement only makes the gate stricter", () => {
    expect(at("pay.expanpress.com", { host: "pay-test.expanpress.com:443" })).toBe(SANDBOX_CHECKOUT_HOST);
    expect(at("pay.expanpress.com", { "x-forwarded-host": "pay-test.expanpress.com, pay.expanpress.com" })).toBe(SANDBOX_CHECKOUT_HOST);
    expect(at(SANDBOX_CHECKOUT_HOST, { host: "pay.expanpress.com", "x-forwarded-host": "pay.expanpress.com" })).toBe(SANDBOX_CHECKOUT_HOST);
    expect(at("pay.expanpress.com", { host: "pay.expanpress.com", "x-forwarded-host": "evil-pay-test.expanpress.com" })).toBe("pay.expanpress.com");
  });
});

// PR 178 review: the checkout page and the route must resolve the same host for the same headers, or the page can offer a form the
// route refuses (or the reverse). In production the request URL's host is the Host header, so the page's header-only rule and the
// route's URL-plus-headers rule agree on every case below. Each case is run through both resolvers.
describe("forwarded-host parity: the page and the route resolve the same host", () => {
  const cases: Array<[string, string, Record<string, string>]> = [
    ["pay-test Host alone", SANDBOX_CHECKOUT_HOST, {}],
    ["live Host, pay-test x-forwarded-host", "pay.expanpress.com", { "x-forwarded-host": SANDBOX_CHECKOUT_HOST }],
    ["pay-test Host with explicit port, live x-forwarded-host", `${SANDBOX_CHECKOUT_HOST}:443`, { "x-forwarded-host": "pay.expanpress.com" }],
    ["pay-test second in a forwarded list", "pay.expanpress.com", { "x-forwarded-host": `pay.expanpress.com, ${SANDBOX_CHECKOUT_HOST}` }],
    ["live Host and live x-forwarded-host", "pay.expanpress.com", { "x-forwarded-host": "pay.expanpress.com" }],
    ["lookalike x-forwarded-host", "pay.expanpress.com", { "x-forwarded-host": "evil-pay-test.expanpress.com" }],
    ["upper case with trailing dot", "PAY-TEST.expanpress.com.", {}],
    ["another host, no forwarded header", "preview.expanpress.vercel.app", {}],
  ];
  it.each(cases)("%s", (_name, host, headers) => {
    const route = checkoutRequestHost(checkoutRequest(host, headers));
    const page = pageRequestHost(host, headers["x-forwarded-host"] ?? null);
    expect(page).toBe(route);
  });

  // The one asymmetry: the route also reads the parsed URL, and the page has only headers. When the URL names pay-test but Host does
  // not, the route is stricter and refuses. The page cannot see the URL, so the route's answer is the authoritative one.
  it("the route is stricter when only the parsed URL names pay-test", () => {
    const urlOnly = new NextRequest(`https://${SANDBOX_CHECKOUT_HOST}/api/billing/checkout?product=${PID}`, {
      headers: { host: "pay.expanpress.com" },
    });
    expect(checkoutRequestHost(urlOnly)).toBe(SANDBOX_CHECKOUT_HOST);
    expect(pageRequestHost("pay.expanpress.com", null)).toBe("pay.expanpress.com");
  });
});

// PR 178 review F-01 (P2): Paddle is absent from the sandbox host allowlist by decision, not by omission. Its checkout is the merchant's
// own default payment link, so there is no fixed sandbox host to allowlist, and a merchant domain cannot prove sandbox. Fail closed.
describe("Paddle on pay-test: no fixed sandbox host, so every Paddle URL is refused (fail closed)", () => {
  it("refuses a Paddle merchant-domain link even when Paddle is in sandbox mode", () => {
    providerMode.paddle = "sandbox";
    expect(sandboxOriginProblem(SANDBOX_CHECKOUT_HOST, "sandbox", "paddle", "https://shop.example.com/buy/pri_1?_ptxn=txn_1"))
      .toBe("live_checkout_url_on_sandbox_origin");
  });

  it("refuses a Paddle link on the sandbox-buy host that the earlier allowlist carried", () => {
    providerMode.paddle = "sandbox";
    expect(sandboxOriginProblem(SANDBOX_CHECKOUT_HOST, "sandbox", "paddle", "https://sandbox-buy.paddle.com/checkout/txn_1"))
      .toBe("live_checkout_url_on_sandbox_origin");
  });
});
