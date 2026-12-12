// B2C buyer consent receipts at checkout (GDPR Article 7(1)). The receipt is written server-side BEFORE any provider redirect.
// Required: the purchase notice (buyer_consent). Optional: the marketing opt-in (buyer_marketing_optin), default unchecked.
// Test world only: the payments module mocks mirror route.test.ts. No live .env is loaded.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";
import { GET, HEAD, POST } from "../route";
import { MatrixRouter } from "../../../../../../src/infrastructure/matrix_router/matrix_router";
import { GLOBAL } from "../../../../../../payments/src/settings_registry";
import { testRouting } from "./support/test_routing";

const adminModule = vi.hoisted(() => ({ mockAdminClient: null as unknown }));
const faults = vi.hoisted(() => ({ reportPaymentFault: vi.fn() }));

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("@sentry/node", () => ({ captureException: vi.fn() }));

// The fault reporter is the spy: a case asserts the path tag of each consent fault.
vi.mock("../../../../../../payments/src/fault_reporter", () => ({ reportPaymentFault: faults.reportPaymentFault }));

// Test world only: the routed provider is enabled for this case (paddle is off in production, so the case switches it on here).
vi.mock("../../../../../../payments/src/settings_registry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../../../payments/src/settings_registry")>();
  const { testRouting } = await import("./support/test_routing");
  return {
    ...actual,
    isEnabledPaymentProvider: (name: string) => testRouting.provider === name || actual.isEnabledPaymentProvider(name),
  };
});

// Both rails the cases use are verified in the test world.
vi.mock("../../webhook/verifiers", () => ({ verifiedProviderNames: () => new Set(["whop", "paddle", "creem"]) }));

vi.mock("../../../../../../payments/config/routing.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../../../payments/config/routing.ts")>();
  const { testRoutingConfig } = await import("./support/test_routing");
  return testRoutingConfig(actual);
});

vi.mock("../../../../../../payments/src/supabase_admin", () => ({
  getSupabaseAdmin: vi.fn(async () => adminModule.mockAdminClient),
}));

vi.mock("../../../../../../src/infrastructure/matrix_router/matrix_router", () => ({
  MatrixRouter: {
    getNextProvider: vi.fn(async (_scope: string, _productId: string, rails: Array<{ provider: string }>) => rails[0]?.provider),
  },
}));

const PID = "57596c19-c550-4bde-b17a-e87b86d005c5";
const OWNER_ID = "c0a80101-0000-4000-8000-000000000001";
const RELEASE_SHA = "a".repeat(64);
const PRODUCT = { id: PID, creator_id: OWNER_ID, release_sha256: RELEASE_SHA, price_usd: "39.00", checkout_mode: "live" };
const CONSENTS = [
  { id: "c1", kind: "C1_data_accuracy", decision: "given", product_id: PID, supersedes: null },
  { id: "c2", kind: "C2_release_approval", decision: "given", product_id: PID, supersedes: null, document_sha256: RELEASE_SHA },
  { id: "c3", kind: "C3_revenue_split", decision: "given", product_id: PID, supersedes: null },
];
// Consent is a requirement (ADR 0073 D7): a consented checkout whose link cannot carry consent is refused before any receipt is written.
// Paddle's hosted link and Whop's link cannot carry it, so these cases route Creem, whose link carries the consent metadata.
const CREEM_URL = "https://creem.io/payment/live-rail";
const CHECKOUT = "http://localhost:3000/api/billing/checkout";

type ReceiptFailure = { message: string } | null;

// What the receipts table answers. `stored` lets a case return rows that do not include the notice.
interface ReceiptsBehaviour {
  failure: ReceiptFailure;
  stored?: (rows: Array<Record<string, unknown>>) => Array<{ id: string; consent_kind: string }>;
}

// Every insert call, in order, plus the redirect events, so a case can assert the order.
let events: string[] = [];
let inserted: Array<Array<Record<string, unknown>>> = [];

function admin(
  rails: Array<{ provider: string; checkout_url: string }>,
  receipts: ReceiptsBehaviour = { failure: null },
  product: Record<string, unknown> = PRODUCT,
) {
  return {
    from: (table: string) => {
      if (table === "products") {
        return {
          select: () => ({
            eq: () => ({ maybeSingle: async () => ({ data: product, error: null }) }),
          }),
        };
      }
      if (table === "consents") {
        return {
          select: () => ({
            eq: () => ({
              in: async () => ({ data: CONSENTS, error: null, count: CONSENTS.length }),
            }),
          }),
        };
      }
      if (table === "product_rails") {
        return {
          select: () => ({
            eq: () => ({
              order: async () => ({ data: rails.map((r) => ({ ...r, weight: 100, active: true })), error: null }),
            }),
          }),
        };
      }
      if (table === "buyer_consent_receipts") {
        return {
          insert: (rows: Array<Record<string, unknown>>) => {
            inserted.push(rows);
            events.push(`insert:${rows.length}`);
            return {
              select: async () => {
                if (receipts.failure) return { data: null, error: receipts.failure };
                const data = receipts.stored
                  ? receipts.stored(rows)
                  : rows.map((row, index) => ({ id: `rcpt-${index}`, consent_kind: row.consent_kind as string }));
                return { data, error: null };
              },
            };
          },
        };
      }
      return {};
    },
  };
}

function getRequest(query: string): NextRequest {
  return new NextRequest(`${CHECKOUT}?product=${PID}${query}`);
}

let redirectSpy: { mockRestore: () => void } | null = null;

beforeEach(() => {
  adminModule.mockAdminClient = null;
  events = [];
  inserted = [];
  faults.reportPaymentFault.mockClear();
  vi.mocked(MatrixRouter.getNextProvider).mockClear();
  vi.stubEnv("PAYMENTS_LIVE_BOOKING_ENABLED", "true");
  vi.stubEnv("PAYMENTS_SANDBOX_DATABASE_REF", "unitchk");
  vi.stubEnv("SUPABASE_URL", "https://unitchk.supabase.co");
  // The redirect order is observed through NextResponse.redirect, the call that builds every provider redirect.
  const real = NextResponse.redirect.bind(NextResponse);
  redirectSpy = vi.spyOn(NextResponse, "redirect").mockImplementation((...args: Parameters<typeof NextResponse.redirect>) => {
    events.push("redirect");
    return real(...args);
  });
});

afterEach(() => {
  redirectSpy?.mockRestore();
  redirectSpy = null;
  testRouting.provider = null;
  vi.unstubAllEnvs();
});

describe("buyer consent receipt: written before the redirect", () => {
  it("writes the purchase-notice receipt before the redirect is returned, with its text version, purpose, sale intent and UTC milliseconds", async () => {
    testRouting.provider = "creem";
    adminModule.mockAdminClient = admin([{ provider: "creem", checkout_url: CREEM_URL }]);

    const res = await GET(getRequest("&buyer_consent=true"));

    expect(res.status).toBe(302);
    expect(events).toEqual(["insert:1", "redirect"]);
    expect(inserted).toHaveLength(1);
    const [notice] = inserted[0];
    expect(notice).toMatchObject({
      product_id: PID,
      provider: "creem",
      consent_kind: "buyer_notice_acceptance",
      granted: true,
      consent_text_version: GLOBAL.delivery.buyer_notice_text_version,
      purposes: [GLOBAL.delivery.buyer_notice_purpose],
    });
    expect(typeof notice.sale_intent_id).toBe("string");
    expect(notice.sale_intent_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(Number.isInteger(notice.recorded_at_ms)).toBe(true);
    expect(notice.recorded_at_ms as number).toBeGreaterThan(1_700_000_000_000);
  });

  it("writes the receipt before the overlay payload is returned on a POST that asks for JSON", async () => {
    // The Paddle overlay carries consent as custom_data, so it is the Paddle path that delivers consent (ADR 0073 D7). It needs a
    // configured client token and environment, and a product with a Paddle price id and a creator handle.
    const o = GLOBAL.payments.paddle.overlay;
    vi.stubEnv(o.client_token_env, "live_tok_receipt");
    vi.stubEnv(o.environment_env, "production");
    testRouting.provider = "paddle";
    adminModule.mockAdminClient = admin(
      [{ provider: "paddle", checkout_url: "https://buy.paddle.com/live-rail" }],
      undefined,
      { ...PRODUCT, paddle_price_id: "pri_live_99", store_product_id: "store_book_1", creators: { handle: "duane" } },
    );
    const req = new NextRequest(CHECKOUT, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ product: PID, buyer_email: "ann@example.com", buyer_email_confirm: "ann@example.com", buyer_consent: true }),
    });

    const res = await POST(req);

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true });
    expect(events).toEqual(["insert:1"]);
  });
});

describe("buyer consent receipt: required purchase notice", () => {
  it("refuses checkout with 400 buyer_notice_required when the notice is not accepted: nothing written, no redirect", async () => {
    testRouting.provider = "creem";
    adminModule.mockAdminClient = admin([{ provider: "creem", checkout_url: CREEM_URL }]);

    const res = await GET(getRequest(""));

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ ok: false, code: "buyer_notice_required" });
    expect(res.headers.get("location")).toBeNull();
    expect(inserted).toHaveLength(0);
    expect(events).not.toContain("redirect");
  });

  it("refuses a JSON checkout whose purchase notice is unticked (buyer_consent false) with the notice message: nothing written, no redirect", async () => {
    testRouting.provider = "creem";
    adminModule.mockAdminClient = admin([{ provider: "creem", checkout_url: CREEM_URL }]);
    const req = new NextRequest(CHECKOUT, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ product: PID, buyer_email: "ann@example.com", buyer_email_confirm: "ann@example.com", buyer_consent: false }),
    });

    const res = await POST(req);

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      ok: false,
      code: "buyer_notice_required",
      error: "Accept the purchase notice to continue. The download link for this purchase is sent to your email.",
    });
    expect(res.headers.get("location")).toBeNull();
    expect(inserted).toHaveLength(0);
    expect(events).not.toContain("redirect");
  });
});

describe("buyer consent receipt: optional marketing opt-in", () => {
  it("an unchecked marketing box writes no marketing row, and checkout still proceeds", async () => {
    testRouting.provider = "creem";
    adminModule.mockAdminClient = admin([{ provider: "creem", checkout_url: CREEM_URL }]);

    const res = await GET(getRequest("&buyer_consent=true&buyer_marketing_optin=false"));

    expect(res.status).toBe(302);
    expect(inserted).toHaveLength(1);
    expect(inserted[0].map((row) => row.consent_kind)).toEqual(["buyer_notice_acceptance"]);
  });

  it("a checked marketing box writes a second receipt with the exact registry purpose, and the download is not conditioned on it", async () => {
    testRouting.provider = "creem";
    adminModule.mockAdminClient = admin([{ provider: "creem", checkout_url: CREEM_URL }]);

    const res = await GET(getRequest("&buyer_consent=true&buyer_marketing_optin=true"));

    expect(res.status).toBe(302);
    expect(inserted[0].map((row) => row.consent_kind)).toEqual(["buyer_notice_acceptance", "marketing_optin"]);
    const marketing = inserted[0][1];
    expect(marketing.purposes).toEqual([
      "product updates for books you bought, related book offers, and other updates we think are relevant to you as a buyer.",
    ]);
    expect(marketing.consent_text_version).toBe(GLOBAL.delivery.buyer_marketing_text_version);
  });

  it("refuses a malformed marketing value with 400 buyer_marketing_invalid, never read as a yes", async () => {
    testRouting.provider = "creem";
    adminModule.mockAdminClient = admin([{ provider: "creem", checkout_url: CREEM_URL }]);

    const res = await GET(getRequest("&buyer_consent=true&buyer_marketing_optin=yes"));

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "buyer_marketing_invalid" });
    expect(inserted).toHaveLength(0);
  });
});

describe("buyer consent receipt: Whop sale without persisted consent", () => {
  it("is blocked with 409 buyer_consent_not_on_record when the store returns no notice receipt, with no redirect, and is reported", async () => {
    testRouting.provider = "creem";
    adminModule.mockAdminClient = admin([{ provider: "creem", checkout_url: CREEM_URL }], {
      failure: null,
      stored: () => [{ id: "rcpt-only-marketing", consent_kind: "marketing_optin" }],
    });

    const res = await GET(getRequest("&buyer_consent=true"));

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ ok: false, code: "buyer_consent_not_on_record" });
    expect(res.headers.get("location")).toBeNull();
    expect(events).not.toContain("redirect");
    expect(faults.reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: { path: "consent_receipt_notice_missing" } }),
    );
  });

  it("takes the provider that is refused without a stored notice from the settings registry, not from a literal", async () => {
    // The provider-specific refusal is gone (ADR 0073 D7): the registry key is removed, and a missing notice receipt is refused on every rail.
    expect("consent_hard_refusal_provider" in GLOBAL.payments).toBe(false);
    testRouting.provider = "creem";
    adminModule.mockAdminClient = admin([{ provider: "creem", checkout_url: CREEM_URL }], {
      failure: null,
      stored: () => [{ id: "rcpt-only-marketing", consent_kind: "marketing_optin" }],
    });

    const res = await GET(getRequest("&buyer_consent=true"));

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ ok: false, code: "buyer_consent_not_on_record" });
    expect(res.headers.get("location")).toBeNull();
  });

  // Whop's link cannot carry consent, so the case that proceeds past a stored notice routes Creem, whose link can.
  it("proceeds to the Whop redirect when the notice receipt is stored, before the redirect", async () => {
    testRouting.provider = "creem";
    adminModule.mockAdminClient = admin([{ provider: "creem", checkout_url: CREEM_URL }]);

    const res = await GET(getRequest("&buyer_consent=true"));

    expect(res.status).toBe(302);
    expect(events).toEqual(["insert:1", "redirect"]);
    expect(new URL(res.headers.get("location")!).origin + new URL(res.headers.get("location")!).pathname).toBe(CREEM_URL);
  });
});

describe("buyer consent receipt: deterministic validation failure is not retryable", () => {
  it("answers 400 consent_receipt_invalid with no Retry-After, writes nothing, no redirect, and reports the path", async () => {
    testRouting.provider = "creem";
    adminModule.mockAdminClient = admin([{ provider: "creem", checkout_url: CREEM_URL }]);
    const saved = GLOBAL.delivery.buyer_notice_text_version;
    GLOBAL.delivery.buyer_notice_text_version = "   ";
    try {
      const res = await GET(getRequest("&buyer_consent=true"));

      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ ok: false, code: "consent_receipt_invalid" });
      expect(res.headers.get("retry-after")).toBeNull();
      expect(res.headers.get("location")).toBeNull();
      expect(inserted).toHaveLength(0);
      expect(events).not.toContain("redirect");
      expect(faults.reportPaymentFault).toHaveBeenCalledWith(
        expect.any(Error),
        expect.objectContaining({ tags: { path: "consent_receipt_invalid" } }),
      );
    } finally {
      GLOBAL.delivery.buyer_notice_text_version = saved;
    }
  });
});

describe("buyer consent receipt: write failure", () => {
  it("refuses checkout with a retryable 503 consent_receipt_unavailable and reports it: no redirect is returned", async () => {
    testRouting.provider = "creem";
    adminModule.mockAdminClient = admin([{ provider: "creem", checkout_url: CREEM_URL }], {
      failure: { message: "insert failed (test)" },
    });

    const res = await GET(getRequest("&buyer_consent=true"));

    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ ok: false, code: "consent_receipt_unavailable" });
    expect(res.headers.get("retry-after")).toBe(String(GLOBAL.payments.checkout_db_retry_after_seconds));
    expect(res.headers.get("location")).toBeNull();
    expect(events).not.toContain("redirect");
    expect(faults.reportPaymentFault).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("insert failed (test)") }),
      expect.objectContaining({ tags: { path: "consent_receipt_write_failed" } }),
    );
  });
});

describe("buyer consent receipt: store faults on a non-Whop rail are refused and reported", () => {
  it("refuses a non-Whop sale whose store returns no notice receipt: 409 buyer_consent_not_on_record with no Retry-After, no redirect, reported as consent_receipt_notice_missing", async () => {
    testRouting.provider = "creem";
    adminModule.mockAdminClient = admin([{ provider: "creem", checkout_url: CREEM_URL }], {
      failure: null,
      stored: () => [{ id: "rcpt-only-marketing", consent_kind: "marketing_optin" }],
    });

    const res = await GET(getRequest("&buyer_consent=true"));

    // A missing notice receipt is refused 409 on every rail (ADR 0073 D7). A retry cannot create the receipt, so there is no Retry-After.
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ ok: false, code: "buyer_consent_not_on_record" });
    expect(res.headers.get("retry-after")).toBeNull();
    expect(res.headers.get("location")).toBeNull();
    expect(events).not.toContain("redirect");
    expect(faults.reportPaymentFault).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: { path: "consent_receipt_notice_missing" } }),
    );
  });

  it("refuses a store that returns zero rows for a sent batch: 503 consent_receipt_unavailable, no redirect, reported as consent_receipt_write_failed", async () => {
    testRouting.provider = "creem";
    adminModule.mockAdminClient = admin([{ provider: "creem", checkout_url: CREEM_URL }], {
      failure: null,
      stored: () => [],
    });

    const res = await GET(getRequest("&buyer_consent=true"));

    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ ok: false, code: "consent_receipt_unavailable" });
    expect(res.headers.get("location")).toBeNull();
    expect(events).not.toContain("redirect");
    expect(faults.reportPaymentFault).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("stored 0 of 1 rows") }),
      expect.objectContaining({ tags: { path: "consent_receipt_write_failed" } }),
    );
  });

  it("reports an insert that throws (rather than returning an error) and refuses with 503, with no redirect", async () => {
    testRouting.provider = "creem";
    const base = admin([{ provider: "creem", checkout_url: CREEM_URL }]);
    adminModule.mockAdminClient = {
      from: (table: string) =>
        table === "buyer_consent_receipts"
          ? {
              insert: () => {
                throw new Error("connection reset (test)");
              },
            }
          : base.from(table),
    };

    const res = await GET(getRequest("&buyer_consent=true"));

    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ ok: false, code: "consent_receipt_unavailable" });
    expect(res.headers.get("location")).toBeNull();
    expect(events).not.toContain("redirect");
    expect(faults.reportPaymentFault).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("insert threw") }),
      expect.objectContaining({ tags: { path: "consent_receipt_write_failed" } }),
    );
  });
});

describe("buyer consent receipt: a HEAD probe is not a buyer action", () => {
  it("answers HEAD like GET (302) but writes no receipt, even when the notice is in the query", async () => {
    testRouting.provider = "creem";
    adminModule.mockAdminClient = admin([{ provider: "creem", checkout_url: CREEM_URL }]);

    const res = await HEAD(new NextRequest(`${CHECKOUT}?product=${PID}&buyer_consent=true`, { method: "HEAD" }));

    expect(res.status).toBe(302);
    expect(inserted).toHaveLength(0);
    expect(events).not.toContain("insert:1");
  });
});
