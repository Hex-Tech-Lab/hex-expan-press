// Whop sandbox sale, end to end against a deployed preview of this branch. Opt-in: the suite skips unless the
// founder sets the variables below. It never runs against production: the base URL must be a preview host.
//
//   E2E_WHOP_BASE_URL        the preview origin, for example https://<preview-host>
//   E2E_WHOP_BUYER_EMAIL     the founder's own address; the delivery email goes here
//   E2E_WHOP_SECRET_FILE     path to the gitignored webhook secret (scripts/.whop-webhook-secret.local)
//
// The card payment is NOT automated. The founder completes the demo-card checkout himself at the sandbox
// purchase_url printed by scripts/whop-sandbox-setup.ts. This spec covers the webhook leg, which is the part
// a test can prove: a signed payment.succeeded is accepted and booked as a Whop sale.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { Webhook } from "standardwebhooks";

const BASE = process.env.E2E_WHOP_BASE_URL ?? "";
const BUYER = process.env.E2E_WHOP_BUYER_EMAIL ?? "";
const SECRET_FILE = process.env.E2E_WHOP_SECRET_FILE ?? "";

const ready = BASE.startsWith("https://") && !BASE.includes("expanpress.com") && BUYER.includes("@") && SECRET_FILE !== "";

test.describe("whop sandbox sale: webhook leg", () => {
  test.skip(!ready, "set E2E_WHOP_BASE_URL (https preview, not production), E2E_WHOP_BUYER_EMAIL and E2E_WHOP_SECRET_FILE to run");

  test("a signed payment.succeeded from the sandbox is accepted", async ({ request }) => {
    // The secret is read from the file and used only to sign; it is never logged or asserted on.
    const secret = readFileSync(SECRET_FILE, "utf8").trim();
    const msgId = `msg_e2e_${Date.now()}`;
    const tsSeconds = Math.floor(Date.now() / 1000);
    const saleId = `pay_e2e_${Date.now()}`;
    const payload = {
      type: "payment.succeeded",
      data: {
        id: saleId,
        subtotal: { amount: "9.00", currency: "usd", decimals: 2, display_decimals: 2 },
        tax_amount: { amount: "0.00", currency: "usd", decimals: 2, display_decimals: 2 },
        tax_behavior: "exclusive",
        total: { amount: "9.00", currency: "usd", decimals: 2, display_decimals: 2 },
        usd_total: { amount: "9.00", currency: "usd", decimals: 2, display_decimals: 2 },
        presentment_total: { amount: "9.00", currency: "usd", decimals: 2, display_decimals: 2 },
        presentment_tax_amount: { amount: "0.00", currency: "usd", decimals: 2, display_decimals: 2 },
        amount_after_fees: { amount: "6.00", currency: "usd", decimals: 2, display_decimals: 2 },
        customer_email: BUYER,
        product_id: "prod_e2e_duane",
        billing_address: { country: "US", city: "Austin", postal_code: "73301", state: "TX", line1: "1 Test St", line2: null, name: "E2E Buyer" },
      },
    };
    const raw = JSON.stringify(payload);
    const signature = new Webhook(Buffer.from(secret, "utf8").toString("base64")).sign(msgId, new Date(tsSeconds * 1000), raw);

    const res = await request.post(`${BASE}/api/billing/webhook/whop`, {
      headers: {
        "content-type": "application/json",
        "webhook-id": msgId,
        "webhook-timestamp": String(tsSeconds),
        "webhook-signature": signature,
      },
      data: raw,
    });

    // Booked means a 2xx with ok: true and recorded not false. A conflict_pending reply is 200 with recorded: false,
    // and that is not a booked sale, so it fails the test with the body.
    const body = await res.text();
    expect(res.status(), `webhook response body: ${body.slice(0, 200)}`).toBeLessThan(300);
    const parsed = JSON.parse(body) as { ok?: unknown; recorded?: unknown };
    expect(parsed.ok, `webhook response body: ${body.slice(0, 200)}`).toBe(true);
    expect(parsed.recorded, `webhook response body: ${body.slice(0, 200)}`).not.toBe(false);
  });
});
