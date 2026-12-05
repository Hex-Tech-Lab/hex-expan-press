// Pairwise suite for WhopAdapter.parseAndValidateWebhook. The factor model is whop_webhook.pict (PICT, order 2).
// Each committed row is asserted against the adapter. A drift test re-runs PICT and fails if the committed rows no longer
// match the model, so the model and the suite cannot diverge silently. PICT must be on PATH (CI installs it).
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Webhook } from "standardwebhooks";

vi.mock("@whop/sdk", () => ({
  WhopClient: vi.fn(function () {
    return { paymentQuotes: { retrieve: vi.fn() } };
  }),
}));

const { WhopAdapter } = await import("../whop.adapter.ts");
const { paymentProviderSetting } = await import("../../../../payments/src/settings_registry.ts");

const MODEL = fileURLToPath(new URL("./whop_webhook.pict", import.meta.url));
const ROWS_FILE = fileURLToPath(new URL("./whop_webhook.pairwise.rows.txt", import.meta.url));

const SIGNING_FIXTURE = "pairwise-fixture-signing-material";
const MSG_ID = "msg_2Hh7cPairwiseWhop";

type Row = {
  verification: "valid" | "bad_signature" | "internal_fault";
  tax_behavior: "exclusive" | "inclusive";
  usd_tax_vs_subtotal: "within" | "over";
  presentment: "none" | "within" | "tax_over_total";
  presentment_currency: "egp" | "usd";
};

const usd = (amount: string) => ({ amount, currency: "usd", decimals: 2, display_decimals: 2 });

function buildSale(row: Row) {
  const taxAmount = row.usd_tax_vs_subtotal === "over" ? "9.01" : "1.26";
  const data: Record<string, unknown> = {
    id: "pay_pairwise_001",
    subtotal: usd("9.00"),
    tax_amount: usd(taxAmount),
    tax_behavior: row.tax_behavior,
    total: usd("10.26"),
    usd_total: usd("10.26"),
    customer_email: "buyer@example.com",
    product_id: "prod_pairwise_001",
    paid_at: "2026-12-03T14:34:30.076Z",
    billing_address: { country: "US", city: "Austin", postal_code: "73301", state: "TX", line1: "1 Test St", line2: null, name: "Test Buyer" },
  };
  if (row.presentment !== "none") {
    const code = row.presentment_currency;
    const over = row.presentment === "tax_over_total";
    data.presentment_total = { amount: over ? "10.00" : "10.26", currency: code, decimals: 2, display_decimals: 2 };
    data.presentment_tax_amount = { amount: over ? "10.01" : "1.26", currency: code, decimals: 2, display_decimals: 2 };
  }
  return { type: "payment.succeeded", data };
}

function sign(raw: string) {
  const ts = Math.floor(Date.now() / 1000);
  const sig = new Webhook(Buffer.from(SIGNING_FIXTURE, "utf8").toString("base64")).sign(MSG_ID, new Date(ts * 1000), raw);
  return { "webhook-id": MSG_ID, "webhook-timestamp": String(ts), "webhook-signature": sig };
}

/** The outcome each factor combination must produce, derived from the adapter's documented refusal order. */
function expectedOutcome(row: Row): { isValid: boolean; httpStatus?: number; error?: string } {
  if (row.verification === "bad_signature") return { isValid: false, httpStatus: 401 };
  if (row.verification === "internal_fault") return { isValid: false, httpStatus: 500 };
  if (row.usd_tax_vs_subtotal === "over") {
    return { isValid: false, httpStatus: 400, error: "Whop tax_amount exceeds the subtotal" };
  }
  if (row.presentment === "tax_over_total" && row.tax_behavior === "exclusive") {
    return { isValid: false, httpStatus: 400, error: "Whop presentment_tax_amount exceeds the presentment total" };
  }
  return { isValid: true };
}

function parseRows(text: string): Row[] {
  const [header, ...lines] = text.trim().split("\n");
  const names = header.split("\t");
  return lines.map((line) => Object.fromEntries(line.split("\t").map((v, i) => [names[i], v]))) as unknown as Row[];
}

const COMMITTED_ROWS = parseRows(readFileSync(ROWS_FILE, "utf8"));

describe("Whop webhook pairwise (PICT order 2)", () => {
  beforeEach(() => {
    // The env key comes from the settings registry, the same accessor the adapter uses, so a registry change applies here too.
    const secretEnv = paymentProviderSetting("whop")?.secret_env;
    if (!secretEnv) throw new Error("whop.secret_env missing from the settings registry");
    vi.stubEnv(secretEnv, SIGNING_FIXTURE);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each(COMMITTED_ROWS.map((r, i) => [i, r] as const))("row %i matches the adapter outcome", async (_i, row) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    const raw = row.verification === "internal_fault" ? (123 as unknown as string) : JSON.stringify(buildSale(row));
    const headers = row.verification === "bad_signature" ? { "webhook-id": MSG_ID, "webhook-timestamp": "1", "webhook-signature": "v1,bogus" } : sign(String(raw));
    const res = await new WhopAdapter().parseAndValidateWebhook(headers, raw);
    const expected = expectedOutcome(row);
    if (expected.isValid) {
      expect(res.isValid).toBe(true);
    } else {
      expect(res).toMatchObject({ isValid: false, httpStatus: expected.httpStatus, ...(expected.error ? { error: expected.error } : {}) });
    }
  });

  it("committed rows equal a fresh PICT run on the model (no drift)", () => {
    const fresh = execFileSync("pict", [MODEL, "/o:2"], { encoding: "utf8" });
    const norm = (rows: Row[]) => rows.map((r) => JSON.stringify(r)).sort();
    expect(norm(parseRows(fresh))).toEqual(norm(COMMITTED_ROWS));
  });
});
