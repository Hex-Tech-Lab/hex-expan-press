// Pairwise (PICT) test for billing / consent / checkout parameters of /api/billing/checkout and webhook buyer_consent.
// Model: docs/testing/pairwise/billing_consent_checkout.model.txt
// Rows:  docs/testing/pairwise/billing_consent_checkout.rows.tsv (57 generated PICT rows, every row asserted below)
// Expected outcomes come from billing_consent_checkout.oracle.ts, written from the specification, not from route.ts.
// Test world only: whop, paddle and creem are routable here; creem through an override of isEnabledPaymentProvider. Production settings keep creem off.
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET, POST } from "../route";
import { portalConsentState, type PortalConsentRow } from "../../../../../src/lib/consent-chain";
import { GLOBAL } from "../../../../../../payments/src/settings_registry";
import { PaddleAdapter } from "../../../../../../src/adapters/payments/paddle.adapter";
import type { SaleCompletedEvent } from "../../../../../../src/domain/payments/payments.port";
import type { PaddleOverlayPayload } from "../../../../../src/lib/paddle-overlay";
import {
  CONSENT_KINDS,
  LIVE_RAIL_URL,
  OLD_SHA,
  PID,
  RELEASE_SHA,
  SANDBOX_RAIL_URL,
  WHOP_CONSENT_CHECKOUT_URL,
  expectedOutcome,
  expectedPortalKey,
  parseRows,
  type PairwiseRow,
} from "./billing_consent_checkout.oracle";

const adminModule = vi.hoisted(() => ({
  mockAdminClient: null as unknown,
  house: false,
}));

const registryOverride = vi.hoisted(() => ({
  sandboxCheckoutEnabled: undefined as boolean | undefined,
  // The buyer-country gate switch (default off, Founder 2026-12-17). These rows assert the gate on.
  buyerCountryGateEnabled: true as boolean,
}));

// The Whop consent checkout (F-1) would call Whop; here it answers a fixed purchase URL (the oracle's WHOP_CONSENT_CHECKOUT_URL).
// These cases imitate a live site without its mail and lock settings. What happens without them: payments/test/delivery_gaps.test.ts.
vi.mock("../../../../../../payments/src/delivery_gaps", () => ({ deliveryGaps: () => [] }));

vi.mock("../../../../../../src/adapters/payments/whop_checkout", async () => {
  const { WHOP_CONSENT_CHECKOUT_URL: url } = await import("./billing_consent_checkout.oracle");
  return { createWhopConsentCheckout: vi.fn(async () => ({ ok: true, url, planId: "plan_pairwise" })) };
});

// Spy on the fault reporter so the consent_not_carried report (route: buyer consent given on a rail whose link cannot carry it) is observable.
const faultReporter = vi.hoisted(() => ({ reportPaymentFault: vi.fn() }));

vi.mock("../../../../../../payments/src/fault_reporter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../../../payments/src/fault_reporter")>();
  return { ...actual, reportPaymentFault: faultReporter.reportPaymentFault };
});

// Test world only: the routed provider (testRouting.provider) is the single primary in the routing config and is enabled in the
// registry; production config is unchanged. See support/test_routing.ts.
vi.mock("../../../../../../payments/config/routing.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../../../payments/config/routing.ts")>();
  const { testRoutingConfig } = await import("./support/test_routing");
  return testRoutingConfig(actual);
});

// The routed provider is set up in the row's own mode, so the rows test consent and rails; rail_credential_mode.test.ts covers a mismatch.
const routedMode = vi.hoisted(() => ({ value: "live" as "live" | "sandbox" }));
vi.mock("../../../../../../payments/src/settings_registry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../../../payments/src/settings_registry")>();
  const { providerInMode } = await import("./support/provider_in_mode");
  const { testRouting } = await import("./support/test_routing");
  return {
    ...actual,
    // Test world only: creem is always routable here so its rows reach the rail. Production settings keep creem switched off.
    isEnabledPaymentProvider: (name: string) =>
      name === "creem" || testRouting.provider === name || actual.isEnabledPaymentProvider(name),
    paymentProviderSetting: (name: string) => {
      const real = actual.paymentProviderSetting(name);
      if (testRouting.provider !== name) return real;
      return providerInMode(name, real, routedMode.value);
    },
    GLOBAL: new Proxy(actual.GLOBAL, {
      get(target, prop, receiver) {
        if (prop === "payments") {
          return {
            ...target.payments,
            ...(registryOverride.sandboxCheckoutEnabled !== undefined ? { sandbox_checkout_enabled: registryOverride.sandboxCheckoutEnabled } : {}),
            buyer_country_gate_enabled: registryOverride.buyerCountryGateEnabled,
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }),
  };
});

vi.mock("../../../../../../payments/src/supabase_admin", () => ({
  getSupabaseAdmin: vi.fn(async () => {
    const { ownerTermsWorld, withTermsRow } = await import("./support/terms_row");
    return withTermsRow(adminModule.mockAdminClient, ownerTermsWorld(adminModule.house));
  }),
}));

vi.mock("../../../../../../src/infrastructure/matrix_router/matrix_router", () => ({
  // Selects the first rail offered, so the routed provider is the row's provider.
  MatrixRouter: {
    getNextProvider: vi.fn(async (_scope: string, _productId: string, rails: Array<{ provider: string }>) => rails[0]?.provider),
  },
}));

import { testRouting } from "./support/test_routing";

// The providers the test world can route (docs/testing/pairwise/billing_consent_checkout.model.txt, provider factor).
const ROUTABLE_IN_TEST_WORLD = new Set(["whop", "paddle", "creem"]);

const MODEL_PATH = fileURLToPath(new URL("../../../../../../docs/testing/pairwise/billing_consent_checkout.model.txt", import.meta.url));
const ROWS_PATH = fileURLToPath(new URL("../../../../../../docs/testing/pairwise/billing_consent_checkout.rows.tsv", import.meta.url));
const PICT_BIN = "/usr/local/bin/pict";
const EXPECTED_ROW_COUNT = 57;
/** The registered sandbox database ref used by the I1 identity column (sandbox_identity). */
const SANDBOX_DB_REF = "unitchk";
const PADDLE_PRICE_ID = "pri_pw_overlay_1";
const PADDLE_WH_SECRET = "whsec_pairwise_test_secret";

const BUYER_EMAIL: Partial<Record<PairwiseRow["buyer_email"], string>> = {
  valid: "buyer@example.com",
  invalid: "not-an-email",
  typo_suggested: "buyer@gmial.com", // valid shape with a likely domain typo: the server accepts it unchanged
};
const COUNTRY_HEADER: Record<PairwiseRow["buyer_country"], string> = {
  us: "US",
  us_territory: "PR",
  non_us: "DE",
};

const ROWS_TSV = readFileSync(ROWS_PATH, "utf8");
const ROWS = parseRows(ROWS_TSV);

function buildConsentRows(row: PairwiseRow): PortalConsentRow[] {
  const c2Sha = row.product_state === "release_hash_mismatch" ? OLD_SHA : RELEASE_SHA;
  const result: PortalConsentRow[] = [];

  for (const kind of CONSENT_KINDS) {
    const docSha = kind === "C2_release_approval" ? c2Sha : null;
    if (kind !== row.consent_kind) {
      result.push({
        id: `${kind}_base`,
        kind,
        decision: "given",
        product_id: PID,
        supersedes: null,
        supersedes_ids: [],
        document_sha256: docSha,
      });
      continue;
    }

    if (row.decision === "given" || row.decision === "refused") {
      result.push({
        id: `${kind}_single`,
        kind,
        decision: row.decision,
        product_id: PID,
        supersedes: null,
        supersedes_ids: [],
        document_sha256: docSha,
      });
    } else if (row.decision === "forked") {
      result.push(
        { id: `${kind}_fork_a`, kind, decision: "given", product_id: PID, supersedes: null, supersedes_ids: [], document_sha256: docSha },
        { id: `${kind}_fork_b`, kind, decision: "refused", product_id: PID, supersedes: null, supersedes_ids: [], document_sha256: docSha },
      );
    } else {
      // resolved_by_set: two forked heads retired by a single successor via supersedes_ids (migration 20261116142329)
      result.push(
        { id: `${kind}_fork_a`, kind, decision: "given", product_id: PID, supersedes: null, supersedes_ids: [], document_sha256: docSha },
        { id: `${kind}_fork_b`, kind, decision: "refused", product_id: PID, supersedes: null, supersedes_ids: [], document_sha256: docSha },
        {
          id: `${kind}_set_head`,
          kind,
          decision: "given",
          product_id: PID,
          supersedes: `${kind}_fork_b`,
          supersedes_ids: [`${kind}_fork_a`, `${kind}_fork_b`],
          document_sha256: docSha,
        },
      );
    }
  }
  return result;
}

function buildAdminMock(row: PairwiseRow) {
  adminModule.house = row.creator_kind === "house";
  const consents = buildConsentRows(row);
  const rails =
    row.product_state === "no_rails"
      ? []
      : [
          {
            provider: row.provider,
            weight: 100,
            checkout_url: row.rail_mode === "sandbox" ? SANDBOX_RAIL_URL : LIVE_RAIL_URL,
            active: true,
          },
        ];

  return {
    from: (table: string) => {
      if (table === "products") {
        const chain = {
          eq: () => chain,
          maybeSingle: async () => ({
            data: {
              id: PID,
              store_product_id: PID, // the assertions below expect the product id as the sale metadata
              creator_id: "c0a80101-0000-4000-8000-000000000001",
              release_sha256: RELEASE_SHA, price_usd: "39.00",
              checkout_mode: row.checkout_mode,
              paddle_price_id: row.provider === "paddle" ? PADDLE_PRICE_ID : null,
              creators: { handle: "pw_creator", is_house: row.creator_kind === "house" },
            },
            error: null,
          }),
          limit: async () => {
            if (row.product_state === "bare_slug_ambiguous") {
              return { data: [{ id: "p-1" }, { id: "p-2" }], error: null };
            }
            if (row.product_state === "bare_slug_single") {
              return { data: [{ id: PID }], error: null };
            }
            return { data: [], error: null };
          },
        };
        return { select: () => chain };
      }
      if (table === "consents") {
        return {
          select: () => ({
            eq: () => ({
              in: async () => ({
                data: consents,
                error: null,
                count: consents.length,
              }),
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
      if (table === "house_release_pins") {
        // The operator's pinned digest for the house file. A mismatched release fails against the pin, as the C2 hash does for creators.
        const pinned = row.product_state === "release_hash_mismatch" ? OLD_SHA : RELEASE_SHA;
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: { sha256: pinned }, error: null }),
            }),
          }),
        };
      }
      return {};
    },
  };
}

function applyRuntimeEnv(row: PairwiseRow): void {
  if (row.vercel_env === "unset_node_prod") {
    vi.stubEnv("VERCEL_ENV", undefined as unknown as string);
    vi.stubEnv("NODE_ENV", "production");
  } else if (row.vercel_env === "unset_node_test") {
    vi.stubEnv("VERCEL_ENV", undefined as unknown as string);
    vi.stubEnv("NODE_ENV", "test");
  } else {
    vi.stubEnv("VERCEL_ENV", row.vercel_env);
  }
  registryOverride.sandboxCheckoutEnabled = row.sandbox_flag === "true";
  // I1: the registered sandbox ref, and SUPABASE_URL pointing at it (matches), at another database (mismatch), or no ref (unset).
  vi.stubEnv("PAYMENTS_SANDBOX_DATABASE_REF", row.sandbox_identity === "unset" ? "" : SANDBOX_DB_REF);
  vi.stubEnv(
    "SUPABASE_URL",
    row.sandbox_identity === "mismatch" ? "https://otherdb.supabase.co" : `https://${SANDBOX_DB_REF}.supabase.co`,
  );
  // S3: a live product is bookable only when the live switch is on (spec section 3). Live rows model a launched live product.
  vi.stubEnv("PAYMENTS_LIVE_BOOKING_ENABLED", row.checkout_mode === "live" ? "true" : "");
  const o = GLOBAL.payments.paddle.overlay;
  vi.stubEnv(o.client_token_env, "tok_pw_overlay");
  vi.stubEnv(o.environment_env, row.checkout_mode === "sandbox" ? "sandbox" : "production");
}

function checkoutRequest(row: PairwiseRow, productParam: string): NextRequest {
  const email = BUYER_EMAIL[row.buyer_email];
  const consentBool = row.buyer_consent === "checked";
  if (row.provider_path === "overlay") {
    const body: Record<string, unknown> = {
      product: productParam,
      buyer_consent: consentBool,
    };
    if (email !== undefined) {
      body.buyer_email = email;
      body.buyer_email_confirm = email;
    }
    return new NextRequest("http://localhost:3000/api/billing/checkout", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        "x-vercel-ip-country": COUNTRY_HEADER[row.buyer_country],
      },
      body: JSON.stringify(body),
    });
  }
  const params = new URLSearchParams({
    product: productParam,
    buyer_consent: consentBool ? "true" : "false",
  });
  if (email !== undefined) params.set("buyer_email", email);
  return new NextRequest(`http://localhost:3000/api/billing/checkout?${params.toString()}`, {
    headers: { "x-vercel-ip-country": COUNTRY_HEADER[row.buyer_country] },
  });
}

function sendCheckout(row: PairwiseRow, productParam: string): Promise<Response> {
  // Test world only: whop, paddle and creem rows are the routed provider for their case. Polar, Fungies and LemonSqueezy are
  // switched off, so their rail is not offered and checkout answers 503 (the oracle pins the status, not the code). See support/test_routing.ts.
  testRouting.provider = ROUTABLE_IN_TEST_WORLD.has(row.provider) ? row.provider : null;
  routedMode.value = row.checkout_mode === "sandbox" ? "sandbox" : "live";
  const req = checkoutRequest(row, productParam);
  return row.provider_path === "overlay" ? POST(req) : GET(req);
}

/** Verifies a signed Paddle transaction.completed webhook carries customData.buyer_consent through to SaleCompletedEvent. */
async function verifyPaddleWebhookConsent(
  customData: Record<string, string>,
  mode: "sandbox" | "production",
  email: string,
): Promise<SaleCompletedEvent> {
  vi.stubEnv(mode === "sandbox" ? "PADDLE_SANDBOX_WEBHOOK_SECRET" : "PADDLE_LIVE_WEBHOOK_SECRET", PADDLE_WH_SECRET);
  vi.stubEnv("PADDLE_ENVIRONMENT", mode);
  vi.stubEnv("PADDLE_PRICE_MAP", JSON.stringify({ [PADDLE_PRICE_ID]: PID }));
  if (mode === "sandbox") vi.stubEnv("VERCEL_ENV", "preview");
  const payload = JSON.stringify({
    event_type: "transaction.completed",
    data: {
      id: `txn_pw_${mode}_${customData.buyer_consent ?? "none"}`,
      currency_code: "USD",
      details: { totals: { total: "900" } },
      items: [{ price: { id: PADDLE_PRICE_ID } }],
      custom_data: { product_id: PID, email, ...customData },
      changed_at: new Date().toISOString(),
    },
  });
  const ts = Math.floor(Date.now() / 1000).toString();
  const h1 = crypto.createHmac("sha256", PADDLE_WH_SECRET).update(`${ts}:${payload}`, "utf8").digest("hex");
  const parsed = await new PaddleAdapter().parseAndValidateWebhook({ "paddle-signature": `ts=${ts};h1=${h1}` }, payload);
  expect(parsed.isValid).toBe(true);
  if (!parsed.isValid) throw new Error("expected valid webhook");
  return parsed.event as SaleCompletedEvent;
}

/**
 * A 302 must land on the rail. Paddle's hosted checkout documents user_email, the only buyer field its link carries: the URL is
 * the rail plus user_email when the buyer gave an email, and exact otherwise. Creem carries the product and the consent.
 */
function assertRedirect(location: string | null, row: PairwiseRow, railUrl: string | undefined): void {
  expect(location).not.toBeNull();
  const target = new URL(location as string);
  const rail = new URL(railUrl as string);
  expect(`${target.origin}${target.pathname}`).toBe(`${rail.origin}${rail.pathname}`);
  if (row.provider === "paddle") {
    const expected = new URL(railUrl as string);
    const email = BUYER_EMAIL[row.buyer_email];
    if (email !== undefined) expected.searchParams.set("user_email", email);
    expect(location).toBe(expected.toString());
  } else if (row.provider === "creem") {
    expect(target.searchParams.get("metadata[product_id]")).toBe(PID);
    expect(target.searchParams.get(`metadata[${GLOBAL.delivery.buyer_consent_metadata_key}]`)).toBe(
      row.buyer_consent === "checked" ? "true" : "false",
    );
  } else {
    // Whop's link carries the buyer's address, locked, and nothing else; with a ticked consent it is the consent checkout's purchase
    // URL, which carries the consent.
    const expected = row.buyer_consent === "checked" ? WHOP_CONSENT_CHECKOUT_URL : (railUrl as string);
    const email = BUYER_EMAIL[row.buyer_email];
    expect(location).toBe(email === undefined ? expected : `${expected}?email=${encodeURIComponent(email)}&email.disabled=1`);
  }
}

/**
 * Pins the consent_not_carried report: the route refuses (409) and reports when a redirect would drop a consent the rail cannot
 * carry (the overlay carries it in custom_data, Creem on its link, Whop in a checkout configuration). Applies to every row.
 */
// Literal expectations, not consentCarriedByRail: a wrong helper must not move the expected value with the actual one. Each value is
// whether the rail carries a ticked consent to the provider (creem: link metadata; whop: checkout-configuration metadata).
const CONSENT_CARRIED_BY_RAIL: Record<string, boolean> = { whop: true, paddle: false, creem: true, polar: false, lemonsqueezy: false, fungies: false };

function expectConsentReport(row: PairwiseRow, status: number, code?: string): void {
  const reported = faultReporter.reportPaymentFault.mock.calls.some(
    ([, context]) => (context as { tags?: { path?: string } } | undefined)?.tags?.path === "consent_not_carried",
  );
  expect(row.provider in CONSENT_CARRIED_BY_RAIL, row.provider).toBe(true);
  const shouldReport = status === 409 && code === "consent_not_carried" && row.buyer_consent === "checked" && CONSENT_CARRIED_BY_RAIL[row.provider] !== true;
  expect(reported).toBe(shouldReport);
}

describe("billing / consent / checkout: PICT pairwise artifact integrity", () => {
  it("saved rows file matches live PICT output and covers all generated rows", () => {
    const liveOut = execFileSync(PICT_BIN, [MODEL_PATH, `/e:${MODEL_PATH.replace(".model.txt", ".seed.tsv")}`], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    expect(liveOut.trim()).toBe(ROWS_TSV.trim());
    expect(ROWS).toHaveLength(EXPECTED_ROW_COUNT);
  });
});

describe(`billing / consent / checkout: ${EXPECTED_ROW_COUNT} PICT pairwise rows`, () => {
  beforeEach(() => {
    adminModule.mockAdminClient = null;
    registryOverride.sandboxCheckoutEnabled = undefined;
    faultReporter.reportPaymentFault.mockClear();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    registryOverride.sandboxCheckoutEnabled = undefined;
  });

  it.each(ROWS)(
    "row #$rowNum: $consent_kind/$decision | $provider/$provider_path | mode=$checkout_mode | flag=$sandbox_flag | env=$vercel_env | $product_state | rail=$rail_mode | email=$buyer_email | consent=$buyer_consent | country=$buyer_country",
    async (row) => {
      applyRuntimeEnv(row);
      adminModule.mockAdminClient = buildAdminMock(row);

      const productParam =
        row.product_state === "bare_slug_ambiguous"
          ? "shared_slug"
          : row.product_state === "bare_slug_single"
            ? "single_slug"
            : PID;

      const res = await sendCheckout(row, productParam);
      const want = expectedOutcome(row);

      expect(res.status).toBe(want.status);
      if (want.code) {
        expect(await res.json()).toMatchObject({ ok: false, code: want.code });
      }
      if (want.status === 200) {
        const body = (await res.json()) as { ok: boolean; kind: string; payload: PaddleOverlayPayload };
        expect(body.ok).toBe(true);
        expect(body.kind).toBe("paddle_overlay");
        const o = GLOBAL.payments.paddle.overlay;
        expect(body.payload.customData[o.buyer_consent_key]).toBe(row.buyer_consent === "checked" ? "true" : "false");
        const wh = await verifyPaddleWebhookConsent(
          body.payload.customData,
          row.checkout_mode === "sandbox" ? "sandbox" : "production",
          BUYER_EMAIL[row.buyer_email] ?? "buyer@example.com",
        );
        expect(wh.buyerEmailConsent).toBe(row.buyer_consent === "checked");
      } else if (want.status === 302) {
        assertRedirect(res.headers.get("location"), row, want.railUrl);
      } else {
        expect(res.headers.get("location")).toBeNull();
      }
      expectConsentReport(row, want.status, want.code);

      // Portal parity check (F-15): portalConsentState must agree with the consent gate for this row's consent_kind.
      // A house title has no creator portal and no creator consents, so the parity applies to creator rows only.
      if (row.creator_kind === "creator") {
        const portal = portalConsentState(buildConsentRows(row), PID, RELEASE_SHA);
        const portalFlag =
          row.consent_kind === "C1_data_accuracy"
            ? portal.hasC1
            : row.consent_kind === "C2_release_approval"
              ? portal.hasC2
              : portal.hasC3;
        expect(portalFlag).toBe(expectedPortalKey(row));
      }
    },
  );
});

describe("billing / consent / checkout: explicit valid paths", () => {
  const US_BUYER = { buyer_email: "absent", buyer_consent: "unchecked", buyer_country: "us" } as const;

  afterEach(() => {
    vi.unstubAllEnvs();
    registryOverride.sandboxCheckoutEnabled = undefined;
  });

  it("resolved_by_set + paddle + redirect + live + production + active live rail succeeds with 302", async () => {
    const row: PairwiseRow = {
      rowNum: 101,
      consent_kind: "C2_release_approval",
      decision: "resolved_by_set",
      provider: "paddle",
      provider_path: "redirect",
      checkout_mode: "live",
      sandbox_flag: "false",
      sandbox_identity: "matches",
      vercel_env: "production",
      product_state: "active_rail",
      rail_mode: "live",
      ...US_BUYER,
      creator_kind: "creator",
    };
    applyRuntimeEnv(row);
    adminModule.mockAdminClient = buildAdminMock(row);
    const res = await sendCheckout(row, PID);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(LIVE_RAIL_URL);
  });

  it("live product with the live switch S3 off is refused at checkout with 403 (no buyer charged into a refused flow)", async () => {
    const row: PairwiseRow = {
      rowNum: 102,
      consent_kind: "C2_release_approval",
      decision: "resolved_by_set",
      provider: "paddle",
      provider_path: "redirect",
      checkout_mode: "live",
      sandbox_flag: "false",
      sandbox_identity: "matches",
      vercel_env: "production",
      product_state: "active_rail",
      rail_mode: "live",
      ...US_BUYER,
      creator_kind: "creator",
    };
    applyRuntimeEnv(row);
    vi.stubEnv("PAYMENTS_LIVE_BOOKING_ENABLED", "");
    adminModule.mockAdminClient = buildAdminMock(row);
    const res = await sendCheckout(row, PID);
    expect(res.status).toBe(403);
    expect(res.headers.get("location")).toBeNull();
  });

  it("resolved_by_set + paddle + redirect + sandbox + sandbox_flag=true + development + sandbox rail succeeds with 302", async () => {
    const row: PairwiseRow = {
      rowNum: 102,
      consent_kind: "C3_revenue_split",
      decision: "resolved_by_set",
      provider: "paddle",
      provider_path: "redirect",
      checkout_mode: "sandbox",
      sandbox_flag: "true",
      sandbox_identity: "matches",
      vercel_env: "development",
      product_state: "active_rail",
      rail_mode: "sandbox",
      ...US_BUYER,
      creator_kind: "creator",
    };
    applyRuntimeEnv(row);
    adminModule.mockAdminClient = buildAdminMock(row);
    const res = await sendCheckout(row, PID);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(SANDBOX_RAIL_URL);
  });

  it("given + paddle + redirect + sandbox + sandbox_flag=false + development + sandbox rail refuses with 403", async () => {
    const row: PairwiseRow = {
      rowNum: 103,
      consent_kind: "C1_data_accuracy",
      decision: "given",
      provider: "paddle",
      provider_path: "redirect",
      checkout_mode: "sandbox",
      sandbox_flag: "false",
      sandbox_identity: "matches",
      vercel_env: "development",
      product_state: "active_rail",
      rail_mode: "sandbox",
      ...US_BUYER,
      creator_kind: "creator",
    };
    applyRuntimeEnv(row);
    adminModule.mockAdminClient = buildAdminMock(row);
    const res = await sendCheckout(row, PID);
    expect(res.status).toBe(403);
    expect(res.headers.get("location")).toBeNull();
  });

  // The pairwise rows cover every pair of factors, but masking gates (refused heads, gated launch) hide the rail-mode mismatch
  // outcome in every generated row. These cases make it, the creem metadata path, and the Paddle overlay -> webhook consent path observable.
  it("live product with a sandbox rail host is refused as 500 even with the sandbox flag on (rail mode mismatch)", async () => {
    const row: PairwiseRow = {
      rowNum: 104,
      consent_kind: "C2_release_approval",
      decision: "given",
      provider: "paddle",
      provider_path: "redirect",
      checkout_mode: "live",
      sandbox_flag: "true",
      sandbox_identity: "matches",
      vercel_env: "preview",
      product_state: "active_rail",
      rail_mode: "sandbox",
      ...US_BUYER,
      creator_kind: "creator",
    };
    applyRuntimeEnv(row);
    adminModule.mockAdminClient = buildAdminMock(row);
    const res = await sendCheckout(row, PID);
    expect(res.status).toBe(500);
    expect(res.headers.get("location")).toBeNull();
  });

  it("sandbox product with a live rail host is refused as 500 when sandbox checkout is open (rail mode mismatch)", async () => {
    const row: PairwiseRow = {
      rowNum: 105,
      consent_kind: "C1_data_accuracy",
      decision: "given",
      provider: "paddle",
      provider_path: "redirect",
      checkout_mode: "sandbox",
      sandbox_flag: "true",
      sandbox_identity: "matches",
      vercel_env: "development",
      product_state: "active_rail",
      rail_mode: "live",
      ...US_BUYER,
      creator_kind: "creator",
    };
    applyRuntimeEnv(row);
    adminModule.mockAdminClient = buildAdminMock(row);
    const res = await sendCheckout(row, PID);
    expect(res.status).toBe(500);
    expect(res.headers.get("location")).toBeNull();
  });

  it("creem rail on a live product redirects with the buyer's consent carried as creem metadata", async () => {
    const row: PairwiseRow = {
      rowNum: 106,
      creator_kind: "creator",
      consent_kind: "C3_revenue_split",
      decision: "given",
      provider: "creem",
      provider_path: "redirect",
      checkout_mode: "live",
      sandbox_flag: "false",
      sandbox_identity: "matches",
      vercel_env: "production",
      product_state: "active_rail",
      rail_mode: "live",
      buyer_email: "valid",
      buyer_consent: "checked",
      buyer_country: "us",
    };
    applyRuntimeEnv(row);
    adminModule.mockAdminClient = buildAdminMock(row);
    const res = await sendCheckout(row, PID);
    expect(res.status).toBe(302);
    assertRedirect(res.headers.get("location"), row, LIVE_RAIL_URL);
  });

  it("paddle rail redirect path with a ticked consent is refused 409 consent_not_carried, so no sale can record the consent as NULL", async () => {
    const row: PairwiseRow = {
      rowNum: 107,
      creator_kind: "creator",
      consent_kind: "C3_revenue_split",
      decision: "given",
      provider: "paddle",
      provider_path: "redirect",
      checkout_mode: "live",
      sandbox_flag: "false",
      sandbox_identity: "matches",
      vercel_env: "production",
      product_state: "active_rail",
      rail_mode: "live",
      buyer_email: "valid",
      buyer_consent: "checked",
      buyer_country: "us",
    };
    applyRuntimeEnv(row);
    adminModule.mockAdminClient = buildAdminMock(row);
    const res = await sendCheckout(row, PID);
    expect(res.status).toBe(409);
    expect(res.headers.get("location")).toBeNull();
    expect(await res.json()).toMatchObject({ ok: false, code: "consent_not_carried" });
    expectConsentReport(row, 409, "consent_not_carried");
  });

  it("paddle rail redirect path without consent carries user_email and no consent parameter; the webhook built from the Location stores NULL", async () => {
    const row: PairwiseRow = {
      rowNum: 108,
      creator_kind: "creator",
      consent_kind: "C3_revenue_split",
      decision: "given",
      provider: "paddle",
      provider_path: "redirect",
      checkout_mode: "live",
      sandbox_flag: "false",
      sandbox_identity: "matches",
      vercel_env: "production",
      product_state: "active_rail",
      rail_mode: "live",
      buyer_email: "valid",
      buyer_consent: "unchecked",
      buyer_country: "us",
    };
    applyRuntimeEnv(row);
    adminModule.mockAdminClient = buildAdminMock(row);
    const res = await sendCheckout(row, PID);
    expect(res.status).toBe(302);
    assertRedirect(res.headers.get("location"), row, LIVE_RAIL_URL);
    const location = new URL(res.headers.get("location")!);
    expect(location.searchParams.get("user_email")).toBe("buyer@example.com");
    expect(location.searchParams.has(`metadata[${GLOBAL.delivery.buyer_consent_metadata_key}]`)).toBe(false);
    expectConsentReport(row, 302);
    // The webhook is built from what the Location carries (its metadata[<key>] parameters become custom_data), not from an empty
    // object. No consent was given, and the Paddle link carries none: the sale stores NULL, which is the truth for this buyer.
    const customData = Object.fromEntries(
      [...location.searchParams]
        .filter(([key]) => key.startsWith("metadata["))
        .map(([key, value]) => [key.slice("metadata[".length, -1), value]),
    );
    const wh = await verifyPaddleWebhookConsent(customData, "production", "buyer@example.com");
    expect(wh.buyerEmailConsent).toBeUndefined();
  });

  it.each(["checked", "unchecked"] as const)(
    "paddle overlay path with buyer_consent=%s returns 200 payload and reaches transaction.completed webhook as %s",
    async (consentState) => {
      const row: PairwiseRow = {
        rowNum: consentState === "checked" ? 108 : 109,
        creator_kind: "creator",
        consent_kind: "C2_release_approval",
        decision: "given",
        provider: "paddle",
        provider_path: "overlay",
        checkout_mode: "live",
        sandbox_flag: "false",
        // A live sale is not on the sandbox database; there, the live return URL is left out (link-origin.test.ts).
        sandbox_identity: "mismatch",
        vercel_env: "production",
        product_state: "active_rail",
        rail_mode: "live",
        buyer_email: "valid",
        buyer_consent: consentState,
        buyer_country: "us",
      };
      applyRuntimeEnv(row);
      adminModule.mockAdminClient = buildAdminMock(row);
      const res = await sendCheckout(row, PID);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { ok: boolean; kind: string; payload: PaddleOverlayPayload };
      expect(body.ok).toBe(true);
      expect(body.kind).toBe("paddle_overlay");
      expect(body.payload.items).toEqual([{ priceId: PADDLE_PRICE_ID, quantity: 1 }]);
      expect(body.payload.customer).toEqual({ email: "buyer@example.com" });
      expect(body.payload.settings.successUrl).toBe(`${GLOBAL.delivery.download_origin}/books/pw_creator/thanks`);
      const o = GLOBAL.payments.paddle.overlay;
      const wantConsentBool = consentState === "checked";
      expect(body.payload.customData[o.buyer_consent_key]).toBe(wantConsentBool ? "true" : "false");

      const wh = await verifyPaddleWebhookConsent(body.payload.customData, "production", "buyer@example.com");
      expect(wh.buyerEmailConsent).toBe(wantConsentBool);
    },
  );
});
