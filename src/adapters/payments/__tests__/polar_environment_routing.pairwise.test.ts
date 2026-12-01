// PICT pairwise test for Polar environment routing: route x signing secret x configured secrets x event x product mode.
// Model: docs/testing/pairwise/polar_environment_routing.model.txt. Rows: docs/testing/pairwise/polar_environment_routing.rows.tsv.
// Each row runs through the real use case (processBillingWebhookUseCase) with the route's real adapter binding and the real
// mode gate. Only the product lookup, ledger and delivery are stubbed, so a row's outcome depends on every factor. No
// database, no network, no .env: the secrets are stubbed per row and restored after each row.
import { describe, it, expect, afterEach, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const mocks = vi.hoisted(() => ({
  persistSale: vi.fn(async (sale: Record<string, unknown>) => sale),
  mirrorToLocalLedger: vi.fn(async () => undefined),
  deliverSaleForWebhook: vi.fn(async () => undefined),
}));

vi.mock("../../../../payments/src/ledger.ts", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../../../../payments/src/ledger.ts")>();
  return {
    ...orig,
    persistSale: mocks.persistSale,
    mirrorToLocalLedger: mocks.mirrorToLocalLedger,
    findSaleAsync: async () => null,
    findRefundAsync: async () => null,
    findRefundReversalAsync: async () => null,
    findByProviderAdjustmentIdAsync: async () => null,
  };
});

vi.mock("../../../../payments/src/delivery.ts", () => ({
  deliverSaleForWebhook: mocks.deliverSaleForWebhook,
  saleDeliveryConfirmed: async () => false,
}));

vi.mock("../../../../payments/src/webhook_core.ts", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../../../../payments/src/webhook_core.ts")>();
  return {
    ...orig,
    withIdempotencyLock: async (_key: string, fn: (fence?: number) => Promise<unknown>) => fn(1),
    resolveProductByAlias: async (alias: string) => {
      // One live and one sandbox product, so the mode gate is exercised for both directions.
      const products: Record<string, { productId: string; creatorHandle: string; currency: string; checkoutMode: string }> = {
        polar_live_product: { productId: "polar_live_product", creatorHandle: "c1", currency: "USD", checkoutMode: "live" },
        polar_sandbox_product: { productId: "polar_sandbox_product", creatorHandle: "c1", currency: "USD", checkoutMode: "sandbox" },
      };
      return products[alias] ?? null;
    },
  };
});

vi.mock("../../../../payments/src/terms.ts", () => ({
  effectiveCreatorSplitPctAsync: async () => 50,
  effectiveCreatorSplitPct: () => 50,
}));

import { processBillingWebhookUseCase } from "../../../use_cases/billing/process_billing_webhook.ts";
import { PolarAdapter } from "../polar.adapter.ts";
import { routableVerifiers } from "../../../../web/app/api/billing/webhook/verifiers";

const MODEL_PATH = path.resolve(import.meta.dirname, "../../../../docs/testing/pairwise/polar_environment_routing.model.txt");
const ROWS_PATH = path.resolve(import.meta.dirname, "../../../../docs/testing/pairwise/polar_environment_routing.rows.tsv");
const PICT_BIN = "/usr/local/bin/pict";
const EXPECTED_ROW_COUNT = 13;

const SANDBOX_KEY = "polar-pairwise-sandbox-secret";
const PRODUCTION_KEY = "polar-pairwise-production-secret";

type Row = Record<"route" | "signed_with" | "configured_secrets" | "event" | "product_mode", string>;

function parseRows(tsv: string): Row[] {
  const [header, ...lines] = tsv.trim().split(/\r?\n/);
  const cols = header!.split("\t");
  return lines.map((line) => Object.fromEntries(cols.map((c, i) => [c, line.split("\t")[i]!])) as Row);
}

const ROWS = parseRows(readFileSync(ROWS_PATH, "utf8"));

// Directed rows, added by hand because PICT's 13 rows never reach these outcomes (no production-route booking, no mode refusal
// with a verified signature). They are not PICT output, so the saved-rows check above still compares the PICT file only.
const DIRECTED_ROWS: Row[] = [
  { route: "production_route", signed_with: "production_secret", configured_secrets: "production_only", event: "paid_sale", product_mode: "live" },
  { route: "sandbox_route", signed_with: "sandbox_secret", configured_secrets: "sandbox_only", event: "paid_sale", product_mode: "live" },
];

/** Expected outcome, written from the routing contract (not taken from the code under test). */
function expected(row: Row): string {
  if (row.route === "shared_route") return "unclaimed_400"; // the shared route never verifies Polar
  // An unsigned request carries no Standard Webhooks headers, so no adapter claims it: refused 400 before any secret is read.
  if (row.signed_with === "unsigned") return "unclaimed_400";
  const env = row.route === "sandbox_route" ? "sandbox" : "production";
  const ownSecretSet = env === "sandbox"
    ? ["sandbox_only", "both"].includes(row.configured_secrets)
    : ["production_only", "both"].includes(row.configured_secrets);
  if (!ownSecretSet) return "secret_missing_500";
  const ownSigned = row.signed_with === (env === "sandbox" ? "sandbox_secret" : "production_secret");
  if (!ownSigned) return "unauthorized_401"; // unsigned, or signed with the other environment's secret
  if (row.event === "unpaid_order") return "ignored_200";
  const saleMode = row.product_mode === "live" ? "production" : "sandbox";
  return saleMode === env ? `booked:${saleMode}` : "refused_422_mode";
}

/** Stubs the two environment secrets for one row. An absent secret is the empty string, which the adapter treats as not set. */
function stubSecrets(row: Row): void {
  const sandbox = ["sandbox_only", "both"].includes(row.configured_secrets);
  const production = ["production_only", "both"].includes(row.configured_secrets);
  vi.stubEnv("POLAR_WEBHOOK_SECRET_SANDBOX", sandbox ? SANDBOX_KEY : "");
  vi.stubEnv("POLAR_WEBHOOK_SECRET_PRODUCTION", production ? PRODUCTION_KEY : "");
}

function bodyFor(row: Row): string {
  if (row.event === "unpaid_order") {
    return JSON.stringify({ type: "order.created", data: { id: "ord_pw_unpaid", paid: false, total_amount: 0, currency: "usd", created_at: "2026-12-02T00:00:00.000Z", customer: { email: "b@example.com" } } });
  }
  const productId = row.product_mode === "live" ? "polar_live_product" : "polar_sandbox_product";
  return JSON.stringify({ type: "order.paid", data: { id: "ord_pw_paid", paid: true, total_amount: 900, currency: "usd", product_id: productId, created_at: "2026-12-02T00:00:00.000Z", customer: { email: "b@example.com" } } });
}

function headersFor(row: Row, body: string): Record<string, string> {
  if (row.signed_with === "unsigned") return {};
  const key = row.signed_with === "sandbox_secret" ? SANDBOX_KEY : PRODUCTION_KEY;
  const ts = Math.floor(Date.now() / 1000).toString();
  const sig = crypto.createHmac("sha256", Buffer.from(key, "utf8")).update(`whid_pw_0001.${ts}.${body}`).digest("base64");
  return { "webhook-id": "whid_pw_0001", "webhook-timestamp": ts, "webhook-signature": `v1,${sig}` };
}

/** Actual outcome: the real use case with the route's real verifier list. A thrown error is classified by its status. */
async function actual(row: Row): Promise<string> {
  mocks.persistSale.mockClear();
  mocks.deliverSaleForWebhook.mockClear();
  const body = bodyFor(row);
  const headers = headersFor(row, body);
  const adapters = row.route === "shared_route"
    ? routableVerifiers()
    : [new PolarAdapter(row.route === "sandbox_route" ? "sandbox" : "production")];
  try {
    await processBillingWebhookUseCase({ headers, body }, adapters);
  } catch (err) {
    const e = err as { httpStatus?: number; senderVerified?: boolean };
    if (e.senderVerified === false) return "unclaimed_400";
    if (e.httpStatus === 500) return "secret_missing_500";
    if (e.httpStatus === 401) return "unauthorized_401";
    if (e.httpStatus === 422) return "refused_422_mode";
    return `unexpected_${e.httpStatus ?? "unknown"}`;
  }
  // A booked sale is classified with the environment it was stored under, so a wrong stamp fails the row.
  const stored = mocks.persistSale.mock.calls[0]?.[0] as { environment?: string } | undefined;
  if (stored) return `booked:${stored.environment ?? "none"}`;
  return "ignored_200";
}

describe("Polar environment routing: PICT pairwise rows", () => {
  afterEach(() => vi.unstubAllEnvs());

  // Skipped visibly (not passed) when PICT is not installed locally. CI installs PICT, and there a missing binary fails below.
  it.skipIf(!existsSync(PICT_BIN) && !process.env.CI)("the saved rows match live PICT output and cover the expected number of rows", () => {
    if (!existsSync(PICT_BIN)) throw new Error(`pict binary missing at ${PICT_BIN}`);
    const live = execFileSync(PICT_BIN, [MODEL_PATH], { encoding: "utf8" });
    // Content, not only the count: a drifted row fails here, so the saved file cannot silently diverge from the model.
    expect(parseRows(live)).toEqual(ROWS);
    expect(ROWS).toHaveLength(EXPECTED_ROW_COUNT);
  });

  it.each(ROWS.map((r, i) => [i + 1, r] as const))("row %i matches the routing contract", async (_n, row) => {
    stubSecrets(row);
    expect(await actual(row)).toBe(expected(row));
  });

  it.each(DIRECTED_ROWS.map((r, i) => [i + 1, r] as const))("directed row %i matches the routing contract", async (_n, row) => {
    stubSecrets(row);
    expect(await actual(row)).toBe(expected(row));
  });

  it("the rows reach every outcome class, including a production booking and a 422 mode refusal", () => {
    const outcomes = new Set([...ROWS, ...DIRECTED_ROWS].map((r) => expected(r)));
    for (const want of ["booked:sandbox", "booked:production", "refused_422_mode", "ignored_200", "unauthorized_401", "secret_missing_500", "unclaimed_400"]) {
      expect(outcomes).toContain(want);
    }
  });
});
