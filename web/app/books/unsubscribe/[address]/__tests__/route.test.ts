import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";

const rpc = vi.hoisted(() => vi.fn());
const admin = vi.hoisted(() => ({ on: true }));
vi.mock("../../../../../../payments/src/supabase_admin", () => ({ getSupabaseAdmin: async () => (admin.on ? { rpc } : null) }));
const reportPaymentFault = vi.hoisted(() => vi.fn());
vi.mock("../../../../../../payments/src/fault_reporter", () => ({ reportPaymentFault }));

import { GLOBAL } from "../../../../../../payments/src/settings_registry";
import { hashEmail } from "../../../../../../payments/src/provider";
import { unsubscribeHeaders, unsubscribeUrl } from "../../../../../../payments/src/unsubscribe";
import { redactDownloadTokens, resetDownloadReportThrottle } from "../../../../../src/lib/download-faults";
import { GET, POST } from "../route";

const HASH = hashEmail("Ann@Example.com ");
const call = (handler: typeof GET, address: string) => handler({} as NextRequest, { params: Promise.resolve({ address }) });
const answer = (error: unknown) => rpc.mockReturnValue({ abortSignal: async () => ({ error }) });

beforeEach(() => {
  admin.on = true;
  rpc.mockReset();
  reportPaymentFault.mockReset();
  resetDownloadReportThrottle();
  answer(null);
});

describe("the unsubscribe link", () => {
  it("is the page of this route, for one spelling of the address, and a mail program can use it with one click", () => {
    expect(unsubscribeUrl("ann@example.com")).toBe(`${GLOBAL.delivery.download_origin}/books/unsubscribe/${HASH}`);
    expect(unsubscribeHeaders("ann@example.com")).toEqual({
      "List-Unsubscribe": `<${GLOBAL.delivery.download_origin}/books/unsubscribe/${HASH}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    });
  });

  it("opening it only asks: scanners open every link", async () => {
    const res = await call(GET, HASH);
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).toContain('<form method="post"><button class="cta" type="submit">Unsubscribe</button></form>');
    expect(html).toContain("still reach you");
    expect(rpc).not.toHaveBeenCalled();
    expect(Object.fromEntries(res.headers)).toMatchObject({ "referrer-policy": "no-referrer", "cache-control": "no-store", "x-robots-tag": "noindex, nofollow" });
  });

  it("the button stores it, within the time a buyer waits", async () => {
    const res = await call(POST, HASH);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("You are unsubscribed");
    expect(rpc).toHaveBeenCalledExactlyOnceWith("record_marketing_optout", { p_email_hash: HASH });
  });

  it.each<[string, () => void, string]>([
    ["the database refuses", () => answer({ message: "row of ann@example.com", code: "57014" }), "unsubscribe: code 57014"],
    ["there is no client", () => void (admin.on = false), "unsubscribe: no database client"],
  ])("never says it worked when %s, and reports it once a minute", async (_case, arrange, message) => {
    arrange();
    for (let i = 0; i < 2; i++) {
      const res = await call(POST, HASH);
      const html = await res.text();
      expect(res.status).toBe(503);
      expect(html).toContain("You are not unsubscribed yet");
      expect(html).toContain("Try again</button>");
    }
    expect(reportPaymentFault).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message }), expect.objectContaining({ area: "unsubscribe", level: "error" }));
  });

  it.each(["", "abc", HASH.slice(1), `${HASH}0`, HASH.toUpperCase(), "ann@example.com"])("an incomplete link (%s) stores nothing and says what to do", async (address) => {
    for (const handler of [GET, POST]) {
      const res = await call(handler, address);
      expect(res.status).toBe(404);
      expect(await res.text()).toContain(GLOBAL.email.support);
    }
    expect(rpc).not.toHaveBeenCalled();
  });

  it("the hash never reaches the error service", () => {
    const sent = redactDownloadTokens({ url: unsubscribeUrl("ann@example.com"), from: `/login?next=${encodeURIComponent(`/books/unsubscribe/${HASH}`)}` });
    expect(JSON.stringify(sent)).not.toContain(HASH);
    expect(sent.url).toContain("/books/unsubscribe/[address]");
    expect(redactDownloadTokens(`/books/unsubscribe%2F${HASH}`)).toBe("/books/unsubscribe%2F[address]");
  });
});
