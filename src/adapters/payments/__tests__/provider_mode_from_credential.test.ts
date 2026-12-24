// ADR-0078 Decision 1: the sale's mode comes from the credential that verified the delivery, never from a payload flag,
// a registry provider_mode or PADDLE_ENVIRONMENT. Every delivery here is really signed.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createHmac, randomBytes } from "node:crypto";

const reportFault = vi.hoisted(() => vi.fn());
vi.mock("../../../../payments/src/fault_reporter.ts", () => ({ reportPaymentFault: reportFault }));

import { PAYMENT_PROVIDERS } from "../../../../payments/src/settings_registry.ts";
import { credentialMode } from "../../../../payments/src/credential_mode.ts";
import { fastspringProvider } from "../../../../payments/src/providers/fastspring.ts";
import { fungiesProvider } from "../../../../payments/src/providers/fungies.ts";
import type { PaymentProviderPort, WebhookParseResult } from "../../../domain/payments/payments.port.ts";
import { LegacyPaymentAdapterWrapper } from "../legacy.adapter.ts";
import { CreemAdapter } from "../creem.adapter.ts";
import { PaddleAdapter } from "../paddle.adapter.ts";
import { WhopAdapter } from "../whop.adapter.ts";
import { stubCredential as bindCredential } from "./support/credential.ts";

const SECRET = randomBytes(16).toString("hex");
type Mode = "live" | "sandbox";
type Flag = Mode | undefined;

const hmac = (data: string, enc: "hex" | "base64") => createHmac("sha256", SECRET).update(data, "utf8").digest(enc);

const stubCredential = (provider: string, mode: Mode | undefined) => bindCredential(provider, mode, SECRET);

const fsOrder = (id: string, live: unknown) => ({
  id: `evt_${id}`, type: "order.completed", created: 1759000000000,
  data: { ...(live === undefined ? {} : { live }), id, total: 29, currency: "USD", customer: { email: "b@example.com" }, items: [{ product: "p1" }] },
});
const fsReturn = (live: unknown) => ({
  id: "evt_r", type: "return.created", created: 1759000000000,
  data: { ...(live === undefined ? {} : { live }), totalReturn: 29, original: { order: "ord_1", total: 29 } },
});
function fastspring(...events: unknown[]): Promise<WebhookParseResult> {
  const body = JSON.stringify({ events });
  return new LegacyPaymentAdapterWrapper(fastspringProvider).parseAndValidateWebhook({ "x-fs-signature": hmac(body, "base64") }, body);
}

function fungies(eventType: string, testMode: unknown): Promise<WebhookParseResult> {
  const body = JSON.stringify({
    id: "evt_1", type: eventType, ...(testMode === undefined ? {} : { testMode }),
    data: {
      items: [{ customFields: { product_id: "p1" } }],
      payment: { id: "pay_1", value: 3900, currency: "USD", currencyDecimals: 2, createdAt: 1759000000000 },
      user: { email: "b@example.com" },
    },
  });
  return new LegacyPaymentAdapterWrapper(fungiesProvider).parseAndValidateWebhook({ "x-fngs-signature": `sha256_${hmac(body, "hex")}` }, body);
}

const OPEN_GATE = { accept: true, databaseRef: "branchref", supabaseUrl: "https://branchref.supabase.co" };
function creem(objectMode: string | undefined, orderMode = objectMode, gate: ConstructorParameters<typeof CreemAdapter>[0] = OPEN_GATE): Promise<WebhookParseResult> {
  const body = JSON.stringify({
    id: "evt_1", eventType: "checkout.completed", created_at: 1728734325927,
    object: {
      id: "ch_1", ...(objectMode === undefined ? {} : { mode: objectMode }),
      order: { id: "ord_1", status: "paid", amount: 1900, amount_paid: 1900, currency: "usd", product: "prod_1", ...(orderMode === undefined ? {} : { mode: orderMode }) },
      customer: { email: "b@example.com" },
    },
  });
  return new CreemAdapter(gate).parseAndValidateWebhook({ "creem-signature": hmac(body, "hex") }, body);
}

const flagged: Record<"fastspring" | "fungies" | "creem", (flag: Flag) => Promise<WebhookParseResult>> = {
  fastspring: (flag) => fastspring(fsOrder("ord_1", flag === undefined ? undefined : flag === "live")),
  fungies: (flag) => fungies("payment_success", flag === undefined ? undefined : flag === "sandbox"),
  creem: (flag) => creem(flag === undefined ? undefined : flag === "live" ? "live" : "test"),
};

const saleMode = (r: WebhookParseResult): unknown => {
  if (!r.isValid || r.event.eventType !== "sale_completed") throw new Error(`expected a sale, got ${JSON.stringify(r)}`);
  return r.event.providerMode;
};

const original = { ...PAYMENT_PROVIDERS };
beforeEach(() => reportFault.mockClear());
afterEach(() => {
  Object.assign(PAYMENT_PROVIDERS, original);
  vi.unstubAllEnvs();
});

describe("credentialMode", () => {
  it.each([
    ["WHOP_SANDBOX_WEBHOOK_SECRET", "sandbox"],
    ["FASTSPRING_LIVE_WEBHOOK_SECRET", "live"],
    ["PADDLE_WEBHOOK_SECRET", undefined],
    ["PADDLE_LIVELY_SECRET", undefined],
    ["LIVE_WEBHOOK_SECRET", undefined],
    ["WHOP_STAGING_API_KEY", undefined],
    ["WHOP_STAGING_LIVE_API_KEY", undefined],
    ["whop_live_api_key", undefined],
    ["", undefined],
    [undefined, undefined],
  ])("%s → %s", (env, expected) => {
    expect(credentialMode(env)).toBe(expected);
  });
});

describe.each(Object.keys(flagged) as (keyof typeof flagged)[])("%s: the credential decides, the payload flag only has to agree", (provider) => {
  it.each(["live", "sandbox"] as const)("%s secret, agreeing or absent flag → that mode", async (mode) => {
    stubCredential(provider, mode);
    expect(saleMode(await flagged[provider](mode))).toBe(mode);
    expect(saleMode(await flagged[provider](undefined))).toBe(mode);
    expect(reportFault).not.toHaveBeenCalled();
  });

  it.each([["live", "sandbox"], ["sandbox", "live"]] as const)("%s secret, %s flag → refused 422 and reported once", async (mode, flag) => {
    stubCredential(provider, mode);
    expect(await flagged[provider](flag)).toMatchObject({ isValid: false, httpStatus: 422, reported: true });
    expect(reportFault).toHaveBeenCalledTimes(1);
    expect(reportFault).toHaveBeenCalledWith(expect.any(Error), {
      area: "payments.provider_mode",
      level: "error",
      tags: { path: "payload_mode_conflict", provider, credential_mode: mode },
    });
  });

  it("a secret whose name carries no mode → a live flag does not make the sale live", async () => {
    stubCredential(provider, undefined);
    expect(saleMode(await flagged[provider]("live"))).toBeUndefined();
  });
});

describe("FastSpring and Fungies edge cases", () => {
  it("one contradicting event refuses the whole FastSpring delivery, so no sibling sale is dropped unrecorded", async () => {
    stubCredential("fastspring", "live");
    expect(await fastspring(fsOrder("ord_1", true), fsOrder("ord_2", false))).toMatchObject({ isValid: false, httpStatus: 422 });
  });

  it.each([["live", false, true], ["live", true, false], ["sandbox", true, false], ["sandbox", false, true]] as const)(
    "a %s FastSpring sale whose envelope flag (%s) and data flag (%s) disagree → 422", async (mode, envelope, data) => {
      stubCredential("fastspring", mode);
      expect(await fastspring({ ...(fsOrder("ord_1", data) as object), live: envelope })).toMatchObject({ isValid: false, httpStatus: 422 });
    });

  it.each([["fastspring", "true"], ["fungies", "false"]] as const)("%s: a present flag that is not a boolean is not agreement → 422", async (provider, value) => {
    stubCredential(provider, "live");
    const r = provider === "fastspring" ? await fastspring(fsOrder("ord_1", value)) : await fungies("payment_success", value);
    expect(r).toMatchObject({ isValid: false, httpStatus: 422 });
  });

  it("a test refund on a live secret is refused; a test refund on a sandbox secret is forwarded", async () => {
    stubCredential("fastspring", "live");
    stubCredential("fungies", "live");
    expect(await fastspring(fsReturn(false))).toMatchObject({ isValid: false, httpStatus: 422 });
    expect(await fungies("payment_refunded", true)).toMatchObject({ isValid: false, httpStatus: 422 });
    stubCredential("fastspring", "sandbox");
    stubCredential("fungies", "sandbox");
    expect(await fastspring(fsReturn(false))).toMatchObject({ isValid: true, event: { eventType: "refund_issued" } });
    expect(await fungies("payment_refunded", true)).toMatchObject({ isValid: true, event: { eventType: "refund_issued" } });
  });

  it("a test event on a secret with no mode is still ignored, as before", async () => {
    stubCredential("fastspring", undefined);
    stubCredential("fungies", undefined);
    expect(await flagged.fastspring("sandbox")).toMatchObject({ isValid: true, event: { eventType: "ignored" } });
    expect(await flagged.fungies("sandbox")).toMatchObject({ isValid: true, event: { eventType: "ignored" } });
  });
});

describe("Creem edge cases", () => {
  it("object and order flags that disagree with each other → 422", async () => {
    stubCredential("creem", "live");
    expect(await creem("live", "test")).toMatchObject({ isValid: false, httpStatus: 422 });
  });

  it.each([
    ["live", "live"], ["live", "prod"], ["sandbox", "test"], ["sandbox", "sandbox"], ["sandbox", "local"],
  ] as const)("a %s secret accepts Creem's own name %s for that mode", async (mode, flag) => {
    stubCredential("creem", mode);
    expect(saleMode(await creem(flag))).toBe(mode);
    expect(reportFault).not.toHaveBeenCalled();
  });

  it.each([
    ["live", "test"], ["live", "sandbox"], ["live", "local"], ["live", "staging"], ["live", ""],
    ["sandbox", "live"], ["sandbox", "prod"], ["sandbox", "staging"], ["sandbox", ""],
  ] as const)("a %s secret refuses the mode %j", async (mode, flag) => {
    stubCredential("creem", mode);
    expect(await creem(flag)).toMatchObject({ isValid: false, httpStatus: 422, reported: true });
    expect(reportFault).toHaveBeenCalledTimes(1);
  });

  it.each(["test", "sandbox", "local"])("a secret with no mode still needs the open test gate for %s", async (flag) => {
    stubCredential("creem", undefined);
    expect(await creem(flag, flag, { accept: false })).toMatchObject({ isValid: false, httpStatus: 400 });
  });

  it("a sandbox secret with no flag still needs the open test gate", async () => {
    stubCredential("creem", "sandbox");
    expect(await creem(undefined, undefined, { accept: false })).toMatchObject({ isValid: false, httpStatus: 400 });
  });
});

describe("Paddle: PADDLE_ENVIRONMENT does not decide the mode", () => {
  function paddle(): Promise<WebhookParseResult> {
    const body = JSON.stringify({
      event_type: "transaction.completed",
      data: {
        id: "txn_1", currency_code: "USD", details: { totals: { total: "1000" } }, items: [{ price: { id: "pri_1" } }],
        custom_data: { product_id: "p1", email: "b@example.com" }, changed_at: "2026-12-01T00:00:00.000Z",
      },
    });
    const ts = Math.floor(Date.now() / 1000);
    return new PaddleAdapter().parseAndValidateWebhook({ "paddle-signature": `ts=${ts};h1=${hmac(`${ts}:${body}`, "hex")}` }, body);
  }
  beforeEach(() => vi.stubEnv("PADDLE_PRICE_MAP", JSON.stringify({ pri_1: "p1" })));

  it.each([["live", "production"], ["sandbox", "sandbox"]] as const)("%s secret with PADDLE_ENVIRONMENT=%s → that mode", async (mode, env) => {
    stubCredential("paddle", mode);
    vi.stubEnv("PADDLE_ENVIRONMENT", env);
    expect(saleMode(await paddle())).toBe(mode);
  });

  it.each([["live", "sandbox"], ["sandbox", "production"]] as const)("%s secret with PADDLE_ENVIRONMENT=%s → 500 and reported", async (mode, env) => {
    stubCredential("paddle", mode);
    vi.stubEnv("PADDLE_ENVIRONMENT", env);
    expect(await paddle()).toMatchObject({ isValid: false, httpStatus: 500, reported: true });
    expect(reportFault).toHaveBeenCalledTimes(1);
  });

  it.each(["production", "sandbox"])("a secret whose name carries no mode with PADDLE_ENVIRONMENT=%s → 500 and reported, so Paddle retries the sale", async (env) => {
    stubCredential("paddle", undefined);
    vi.stubEnv("PADDLE_ENVIRONMENT", env);
    expect(await paddle()).toMatchObject({ isValid: false, httpStatus: 500, reported: true });
    expect(reportFault).toHaveBeenCalledTimes(1);
  });
});

describe("Whop: a registry provider_mode that disagrees with the secret is refused", () => {
  function whop(): Promise<WebhookParseResult> {
    const usd = (amount: string) => ({ amount, currency: "usd", decimals: 2 });
    const body = JSON.stringify({
      type: "payment.succeeded",
      data: { id: "pay_1", product_id: "p1", customer_email: "b@example.com", subtotal: usd("9.00"), total: usd("9.00"), paid_at: "2026-12-01T00:00:00.000Z" },
    });
    const ts = Math.floor(Date.now() / 1000);
    return new WhopAdapter().parseAndValidateWebhook({ "webhook-id": "msg_1", "webhook-timestamp": String(ts), "webhook-signature": `v1,${hmac(`msg_1.${ts}.${body}`, "base64")}` }, body);
  }

  it.each([["sandbox", "live"], ["live", "sandbox"], [undefined, "live"]] as const)("%s secret with provider_mode=%s → 500 and reported", async (mode, registryMode) => {
    stubCredential("whop", mode);
    PAYMENT_PROVIDERS.whop = { ...PAYMENT_PROVIDERS.whop!, provider_mode: registryMode };
    expect(await whop()).toMatchObject({ isValid: false, httpStatus: 500, reported: true });
    expect(reportFault).toHaveBeenCalledWith(expect.any(Error), {
      area: "whop.adapter",
      level: "error",
      tags: { path: "config_provider_mode_conflict" },
    });
  });

  it("the committed registry entry (sandbox secret, sandbox mode) does not hit the refusal", async () => {
    vi.stubEnv("WHOP_SANDBOX_WEBHOOK_SECRET", SECRET);
    await whop();
    expect(reportFault).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ tags: { path: "config_provider_mode_conflict" } }));
  });
});
