// Every combination (PICT): the link source reaches Whop, and missing it never costs a sale or a consent.
// Model and rows: docs/testing/pairwise/whop_link_source.model.txt and .rows.tsv. The expected values below are written from the
// rule, not taken from consent-carry.ts.
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ create: vi.fn(), report: vi.fn(), max: 50 }));
vi.mock("../../../../../../src/adapters/payments/whop_checkout", () => ({ createWhopConsentCheckout: h.create }));
vi.mock("../../../../../../payments/src/fault_reporter", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../../../../payments/src/fault_reporter")>()),
  reportPaymentFault: h.report,
}));
vi.mock("../../../../../../payments/src/settings_registry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../../../payments/src/settings_registry")>();
  const payments = new Proxy(actual.GLOBAL.payments, { get: (t, p, r) => (p === "whop_source_checkouts_max" ? h.max : Reflect.get(t, p, r)) });
  return { ...actual, GLOBAL: new Proxy(actual.GLOBAL, { get: (t, p, r) => (p === "payments" ? payments : Reflect.get(t, p, r)) }) };
});

import { attributionRef } from "../../../../../src/lib/attribution";
import { carryConsent } from "../consent-carry";
import { resetSharedConsentCheckoutsForTest } from "../consent-checkout-reuse";

const PLAIN = "https://whop.com/checkout/plan_a";
const MADE = "https://whop.com/checkout/ch_made";
const ATTRS = {
  none: {},
  named: { src: "creator_bio" },
  named_with_click: { src: "creator_bio", dub_id: "click123" },
  click_only: { dub_id: "click123" },
  unsafe: { src: "a b<script>", dub_id: "x:y" },
} as Record<string, { src?: string; dub_id?: string }>;

const [head, ...lines] = readFileSync(new URL("../../../../../../docs/testing/pairwise/whop_link_source.rows.tsv", import.meta.url), "utf8").trim().split("\n");
const names = head.trim().split("\t");
const rows = lines.map((line) => Object.fromEntries(line.trim().split("\t").map((v, i) => [names[i], v])) as Record<string, string>);

const input = (source: string, consent: boolean | undefined, over: Partial<Parameters<typeof carryConsent>[0]> = {}) => ({
  rail: { provider: "whop", checkout_url: PLAIN } as Parameters<typeof carryConsent>[0]["rail"],
  productId: "p1",
  redirectUrl: PLAIN,
  overlayCarries: false,
  consent,
  attribution: attributionRef((p) => ATTRS[source][p] ?? null),
  probe: false,
  ...over,
});

describe("the link source on the way to Whop", () => {
  beforeEach(() => {
    resetSharedConsentCheckoutsForTest();
    h.create.mockReset().mockResolvedValue({ ok: true, url: MADE, planId: "plan_a" });
    h.report.mockReset();
    h.max = 50;
  });

  it.each(rows)("$Consent, source $Source, Whop $Whop, room $Room, $Method, $Rail", async (r) => {
    if (r.Room === "full") {
      h.max = 1;
      await carryConsent(input("named", undefined, { attribution: "somebody_else" }));
      h.create.mockClear();
    }
    if (r.Room === "off") h.max = 0;
    if (r.Whop === "refuses") h.create.mockResolvedValue({ ok: false, reason: "down" });
    if (r.Whop === "throws") h.create.mockRejectedValue(new Error("lost"));

    const ticked = r.Consent === "ticked";
    const consent = ticked ? true : r.Consent === "unticked" ? false : undefined;
    const run = () => carryConsent(input(r.Source, consent, { probe: r.Method === "probe", rail: { provider: r.Rail, checkout_url: PLAIN } as never }));

    const atWhop = r.Rail === "whop" && r.Method === "open";
    const sends = atWhop && r.Room === "free" && (r.Source === "named" || r.Source === "named_with_click");
    const calls = atWhop && (ticked || sends);

    if (calls && ticked && r.Whop === "throws") {
      // As before this rule: the route answers a server error, the consent is never dropped in silence.
      await expect(run()).rejects.toThrow("lost");
    } else {
      const out = await run();
      const mustHoldConsent = calls && ticked;
      if (mustHoldConsent && r.Whop === "refuses") {
        expect(out.ok).toBe(false);
        if (!out.ok) expect(out.response.status).toBe(503);
      } else {
        // Without a consent every failure at Whop still leaves the buyer the plain link.
        expect(out).toEqual({ ok: true, redirectUrl: calls && r.Whop === "answers" ? MADE : PLAIN });
      }
    }
    // Reports: a full list, or a rejected call that only cost the source. Never for a setting that is off.
    const named = r.Source === "named" || r.Source === "named_with_click";
    expect(h.report.mock.calls.map(([, c]) => [c.tags.path, c.level])).toEqual(
      atWhop && named && r.Room === "full"
        ? [["source_checkouts_full", "warning"]]
        : sends && !ticked && r.Whop === "throws"
          ? [["source_checkout_failed", "warning"]]
          : [],
    );
    expect(h.create.mock.calls.map(([sent]) => sent)).toEqual(
      calls ? [{ railUrl: PLAIN, productId: "p1", ...(ticked ? { consent: true } : {}), ...(sends ? { source: "creator_bio" } : {}) }] : [],
    );
  });

  it("the shared checkout is made without the buyer's address; each buyer's own link carries it, locked", async () => {
    const forBuyer = (email: string) => `${PLAIN}?email=${encodeURIComponent(email)}&email.disabled=1`;
    for (const [email, consent] of [["ann+books@example.com", undefined], ["bob@example.com", undefined], ["cy@example.com", true]] as const) {
      const out = await carryConsent(input("named", consent, { redirectUrl: forBuyer(email) }));
      expect(out).toEqual({ ok: true, redirectUrl: `${MADE}?email=${encodeURIComponent(email)}&email.disabled=1` });
    }
    expect(h.create).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(h.create.mock.calls)).not.toContain("example.com");
  });

  it("when Whop fails, the plain link still carries the address", async () => {
    h.create.mockResolvedValue({ ok: false, reason: "down" });
    const plain = `${PLAIN}?email=ann%40example.com&email.disabled=1`;
    expect(await carryConsent(input("named", undefined, { redirectUrl: plain }))).toEqual({ ok: true, redirectUrl: plain });
  });

  it("after a failure nobody waits for Whop again until the pause is over, and a ticked box is still tried", async () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(1_000);
    try {
      h.create.mockResolvedValue({ ok: false, reason: "down" });
      for (const name of ["a", "b", "a"]) expect(await carryConsent(input("named", undefined, { attribution: name }))).toEqual({ ok: true, redirectUrl: PLAIN });
      expect(h.create).toHaveBeenCalledTimes(1);
      expect((await carryConsent(input("named", true))).ok).toBe(false);
      expect(h.create).toHaveBeenCalledTimes(2);
      h.create.mockResolvedValue({ ok: true, url: MADE, planId: "plan_a" });
      clock.mockReturnValue(1_000 + 30_000);
      expect(await carryConsent(input("named", undefined))).toEqual({ ok: true, redirectUrl: MADE });
    } finally {
      clock.mockRestore();
    }
  });

  it("a failure of one product's link pauses only that link, counted from the failure", async () => {
    const other = { rail: { provider: "whop", checkout_url: "https://whop.com/checkout/plan_b" } as never };
    let time = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => time);
    try {
      h.create.mockImplementationOnce(async () => {
        time = 3_000; // the call waited for its whole time limit
        return { ok: false, reason: "timeout" };
      });
      await carryConsent(input("named", undefined));
      expect(await carryConsent(input("named", undefined, other))).toEqual({ ok: true, redirectUrl: MADE });
      time = 32_999;
      expect(await carryConsent(input("named", undefined))).toEqual({ ok: true, redirectUrl: PLAIN });
      time = 33_000;
      expect(await carryConsent(input("named", undefined))).toEqual({ ok: true, redirectUrl: MADE });
    } finally {
      clock.mockRestore();
    }
  });

  it("a ticked box gets the ready checkout without the source when the one with it fails", async () => {
    await carryConsent(input("none", true));
    h.create.mockResolvedValue({ ok: false, reason: "down" });
    expect(await carryConsent(input("named", true))).toEqual({ ok: true, redirectUrl: MADE });
    // Paused now: the next one goes straight to the ready checkout.
    expect(await carryConsent(input("named_with_click", true))).toEqual({ ok: true, redirectUrl: MADE });
    expect(h.create).toHaveBeenCalledTimes(2);
  });

  it("the rows contain the main case: a named link, Whop answers, with and without a ticked box", () => {
    const main = rows.filter((r) => r.Source === "named" && r.Whop === "answers" && r.Room === "free" && r.Method === "open" && r.Rail === "whop");
    expect(new Set(main.map((r) => r.Consent === "ticked"))).toEqual(new Set([true, false]));
  });

  it("buyers of the same link share one checkout, whatever their click id", async () => {
    await Promise.all(["a", "b", "c"].map((click) => carryConsent(input("named", undefined, { attribution: `creator_bio:${click}` }))));
    expect(h.create).toHaveBeenCalledTimes(1);
  });

  it("invented sources stop at the limit, are reported, and a known source still counts", async () => {
    h.max = 3;
    const go = (name: string) => carryConsent(input("named", undefined, { attribution: name }));
    for (let i = 0; i < 20; i += 1) expect((await go(`made_up_${i}`)).ok).toBe(true);
    expect(h.create).toHaveBeenCalledTimes(3);
    expect(h.report.mock.calls.map(([, c]) => c.tags.path)).toEqual(Array.from({ length: 17 }, () => "source_checkouts_full"));
    expect(await go("made_up_1")).toEqual({ ok: true, redirectUrl: MADE });
    // A ticked box still gets its own checkout, without the source.
    await carryConsent(input("named", true, { attribution: "made_up_99" }));
    expect(h.create.mock.calls.at(-1)?.[0]).toEqual({ railUrl: PLAIN, productId: "p1", consent: true });
  });
});
