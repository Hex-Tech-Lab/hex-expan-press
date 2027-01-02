import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { LEGAL_SETTING_TARGETS, legalSettingValues, syncLegalPages, syncLegalSettings } from "../../scripts/sync_legal_settings";
import { DEFAULT_GLOBAL } from "../../payments/src/settings_registry";

const ROOT = path.resolve(import.meta.dirname, "../..");
<<<<<<< HEAD
const VALUES = { "storefront.seller_name": "Expan & Press LLC", "delivery.refund_window_days": "30", "delivery.link_ttl_days": "10", "retention.buyer_contact_days": "200 days", "watermark.file_retention_days": "100", "watermark.row_retention_days": "5 years" };
=======
const VALUES = { "storefront.seller_name": "Expan & Press LLC", "delivery.refund_window_days": "30", "delivery.link_ttl_days": "10", "retention.buyer_contact_days": "200 days", "storefront.copyright_year": "2031" };
>>>>>>> origin/cc/small-things

describe("legal pages follow the settings", () => {
  it("the committed pages match the default settings", () => {
    expect(syncLegalPages(ROOT, true, legalSettingValues(DEFAULT_GLOBAL))).toEqual([]);
  });

  it("a changed seller, refund window, link lifetime and email retention reach every page, and check mode writes nothing", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "legal-"));
    for (const t of LEGAL_SETTING_TARGETS) cpSync(path.join(ROOT, t.path), path.join(tmp, t.path));
    expect(syncLegalPages(tmp, true, VALUES)).toHaveLength(LEGAL_SETTING_TARGETS.length);
    const text = (rel: string) => readFileSync(path.join(tmp, rel), "utf8").replace(/<[^>]+>/g, "");
    expect(text("web/public/books/legal/terms.html")).toContain("within 14 days of purchase");
    syncLegalPages(tmp, false, VALUES);
    const terms = text("web/public/books/legal/terms.html");
    expect(terms).toContain("within 30 days of purchase");
    expect(terms).toContain("valid for 10 days");
    expect(terms).toContain("Expan &amp; Press LLC is the seller unless");
    expect(text("web/public/books/legal/refund-policy.html")).toMatch(/30-day refund/);
    expect(text("web/public/books/legal/privacy.html")).toContain("up to 200 days after your last purchase");
<<<<<<< HEAD
    expect(text("web/public/books/legal/privacy.html")).toContain("we delete the stored file 100 days after your purchase");
    expect(text("web/public/books/legal/privacy.html")).toContain("links the code to your order for 5 years after the purchase");
=======
    for (const t of LEGAL_SETTING_TARGETS) expect(text(t.path), t.path).toContain("&copy; 2031 ");
>>>>>>> origin/cc/small-things
    // The legal withdrawal right stays 14 days whatever refund window we choose.
    expect(text("web/public/books/legal/refund-policy.html")).toContain("legal right to withdraw from a purchase within 14 days");
    expect(syncLegalPages(tmp, true, VALUES)).toEqual([]);
  });

  it.each([[1_095, "3 years"], [365, "1 year"], [400, "400 days"], [1, "1 day"]])("%i days are written as %s", (days, text) => {
    const settings = { ...DEFAULT_GLOBAL, retention: { ...DEFAULT_GLOBAL.retention, buyer_contact_days: days } };
    expect(legalSettingValues(settings)["retention.buyer_contact_days"]).toBe(text);
  });

  it("the record of a copy is never said to go before its file or the address", () => {
    const settings = (row: number, file: number, contact: number) => ({
      ...DEFAULT_GLOBAL,
      watermark: { ...DEFAULT_GLOBAL.watermark, row_retention_days: row, file_retention_days: file },
      retention: { ...DEFAULT_GLOBAL.retention, buyer_contact_days: contact },
    });
    const said = (...days: [number, number, number]) => legalSettingValues(settings(...days))["watermark.row_retention_days"];
    expect([said(730, 365, 365), said(365, 730, 365), said(365, 365, 730)]).toEqual(["2 years", "2 years", "2 years"]);
  });

  it("states the same record period on both privacy pages, and no longer seven years", () => {
    for (const rel of ["web/public/books/legal/privacy.html", "web/public/privacy.html"]) {
      const html = readFileSync(path.join(ROOT, rel), "utf8");
      expect(html).toMatch(/Order, tax, accounting, and download records(?::<\/b>| are kept) until three years after we file the tax return for the year they belong to\./);
      expect(html).not.toMatch(/seven years/i);
    }
  });

  it("buyers are told about the hidden code on both pages", () => {
    const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");
    expect(read("web/public/books/legal/privacy.html")).toContain("carries a hidden code. Your name and email address are not in the code.");
    expect(read("web/public/books/legal/privacy.html")).toContain("To find the order a copy came from if the book is shared without permission.");
    expect(read("web/public/books/legal/terms.html")).toContain("Each PDF copy carries a hidden code that lets us find the order it was sold with.");
  });

  it("refuses an unknown key and a page that lost a tagged value", () => {
    expect(() => syncLegalSettings('<span data-setting="nope">x</span>', VALUES)).toThrow("unknown data-setting key 'nope'");
    const tmp = mkdtempSync(path.join(tmpdir(), "legal-"));
    for (const t of LEGAL_SETTING_TARGETS) cpSync(path.join(ROOT, t.path), path.join(tmp, t.path));
    const terms = path.join(tmp, LEGAL_SETTING_TARGETS[0].path);
    writeFileSync(terms, readFileSync(terms, "utf8").replace('<span data-setting="delivery.refund_window_days">14</span>', "14"));
    expect(() => syncLegalPages(tmp, true, VALUES)).toThrow(/0 data-setting tags for delivery\.refund_window_days, expected 1/);
  });
});
