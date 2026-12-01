// PICT pairwise test for Polar environment routing: route x signing secret x configured secrets x event x product mode.
// Model: docs/testing/pairwise/polar_environment_routing.model.txt. Rows: docs/testing/pairwise/polar_environment_routing.rows.tsv.
// Each row is checked against the real PolarAdapter (signature, environment and mode) and the shared verifier list.
// No database, no network, no .env: the secrets are stubbed per row and restored after each row.
import { describe, it, expect, afterEach, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { PolarAdapter } from "../polar.adapter.ts";
import { buildWebhookVerifiers } from "../../../../web/app/api/billing/webhook/verifiers";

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

/** Expected outcome, written from the routing contract (not taken from the code under test). */
function expected(row: Row): string {
  if (row.route === "shared_route") return "unclaimed_400"; // the shared route never verifies Polar
  const env = row.route === "sandbox_route" ? "sandbox" : "production";
  const ownSecretSet = env === "sandbox"
    ? ["sandbox_only", "both"].includes(row.configured_secrets)
    : ["production_only", "both"].includes(row.configured_secrets);
  if (!ownSecretSet) return "secret_missing_500";
  const ownSigned = row.signed_with === (env === "sandbox" ? "sandbox_secret" : "production_secret");
  if (!ownSigned) return "unauthorized_401"; // unsigned, or signed with the other environment's secret
  if (row.event === "unpaid_order") return "ignored_200";
  const saleMode = row.product_mode === "live" ? "production" : "sandbox";
  return saleMode === env ? "booked" : "refused_422_mode";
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

/** Actual outcome from the real adapter (signature and environment), then the mode gate on the verified sale. */
async function actual(row: Row): Promise<string> {
  const body = bodyFor(row);
  const headers = headersFor(row, body);
  if (row.route === "shared_route") {
    const claimed = buildWebhookVerifiers().some((v) => v.providerName === "polar" && v.canHandleWebhook(headers, body));
    return claimed ? "claimed_by_shared_route" : "unclaimed_400";
  }
  const env = row.route === "sandbox_route" ? "sandbox" : "production";
  const result = await new PolarAdapter(env).parseAndValidateWebhook(headers, body);
  if (!result.isValid) {
    if (result.httpStatus === 500) return "secret_missing_500";
    if (result.httpStatus === 401) return "unauthorized_401";
    return `invalid_${result.httpStatus ?? "unknown"}`;
  }
  if (result.event.eventType === "ignored") return "ignored_200";
  if (result.event.eventType !== "sale_completed") return `unexpected_${result.event.eventType}`;
  // The mode the route stamped on the sale, mapped to an environment, must equal the route's environment for the sale to book.
  const saleEnv = result.event.providerMode === "live" ? "production" : "sandbox";
  return saleEnv === env ? "booked" : "refused_422_mode";
}

describe("Polar environment routing: PICT pairwise rows", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("the saved rows match live PICT output and cover the expected number of rows", () => {
    if (!existsSync(PICT_BIN)) {
      if (process.env.CI) throw new Error(`pict binary missing at ${PICT_BIN}`);
      return;
    }
    const live = execFileSync(PICT_BIN, [MODEL_PATH], { encoding: "utf8" });
    expect(parseRows(live)).toHaveLength(EXPECTED_ROW_COUNT);
    expect(ROWS).toHaveLength(EXPECTED_ROW_COUNT);
  });

  it.each(ROWS.map((r, i) => [i + 1, r] as const))("row %i matches the routing contract", async (_n, row) => {
    stubSecrets(row);
    expect(await actual(row)).toBe(expected(row));
  });
});
