import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { GLOBAL } from "../../payments/src/settings_registry";

// A full refund ends the download link (payments/src/link_revocation.ts), and the buyer pages say so. No buyer page names a specific provider. The creator (B2B) page still says that the
// Merchant of Record decides refunds; the buyer pages state ExpanPress's own refund window (Whop's Seller Terms: refunds are the seller's).
const read = (rel: string) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8").replace(/<\/?span\b[^>]*data-setting[^>]*>([^<]*)<\/span>/g, "$1");
const REVOCATION_CLAIM = /revok|access (ends|will end|is removed|is terminated|stops)|lose (your )?access|no longer (have|hold) access|terminat\w* (your )?access/i;

// Payment and infrastructure provider names. Buyer pages must not name any of them: provider names live only in
// the buyer providers page (web/public/books/legal/providers.html), which the buyer pages link to.
const PROVIDER_NAME = /\b(paddle|whop|polar|creem|stripe|lemon ?squeezy|payhip|supabase|resend|vercel|cloudflare|sentry|upstash|google|firma|openrouter|exa|brave|hikerapi|decodo|youtube)\b/i;
const BUYER_PAGES = ["public/books/legal/terms.html", "public/books/legal/privacy.html", "public/books/legal/refund-policy.html"];

describe("refund copy matches code", () => {
  it("does not promise that download access is revoked on refund", () => {
    expect(read("public/refund-policy.html")).not.toMatch(REVOCATION_CLAIM);
    expect(read("public/terms.html")).not.toMatch(REVOCATION_CLAIM);
  });

  it("names the Merchant of Record generically as the party that decides refunds", () => {
    expect(read("public/refund-policy.html")).toMatch(/Merchant of Record/i);
  });
});

describe("buyer refund copy (B2C set)", () => {
  it("says that a full refund switches the download link off, which the code does", () => {
    for (const page of ["public/books/legal/refund-policy.html", "public/books/legal/terms.html"]) {
      expect(read(page), page).toContain("Once a full refund is issued, any active download link for that order is switched off.");
    }
  });

  it("states the refund and link windows from the settings, on both pages", () => {
    const refund = `within ${GLOBAL.delivery.refund_window_days} days of purchase`;
    expect(read("public/books/legal/refund-policy.html")).toContain(refund);
    expect(read("public/books/legal/terms.html")).toContain(refund);
    expect(read("public/books/legal/terms.html")).toContain(`valid for ${GLOBAL.delivery.link_ttl_days} days`);
  });

  it("names ExpanPress as the seller, unless the receipt names a seller of record, and claims no country limit", () => {
    const terms = read("public/books/legal/terms.html");
    expect(terms).toContain("ExpanPress is the seller unless checkout or your receipt says that the payment provider is the seller of record");
    expect(terms).not.toMatch(/only to buyers in the United States|once organized/i);
    for (const page of BUYER_PAGES) expect(read(page), page).not.toMatch(/refunds are decided by|decides refunds for that order/i);
  });

  it("offers the refund for any reason and leaves the final say to a provider that is the seller of record", () => {
    for (const page of ["public/books/legal/refund-policy.html", "public/refund-policy.html"]) {
      expect(read(page), page).toMatch(/We offer a full refund within 14 days of purchase, for any reason/);
      expect(read(page), page).toMatch(/seller of record on your receipt, it has the final say/i);
      expect(read(page), page).not.toMatch(/paddle/i);
    }
  });

  it("names no payment or infrastructure provider on the buyer pages", () => {
    for (const page of BUYER_PAGES) {
      expect(read(page), page).not.toMatch(PROVIDER_NAME);
    }
  });

  it("links the buyer pages to the single providers page", () => {
    expect(read("public/books/legal/privacy.html")).toMatch(/href="\/books\/legal\/providers\.html"/);
  });
});
