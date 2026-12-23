import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { LEGAL_SETTING_TARGETS, legalSettingValues, syncLegalPages, syncLegalSettings } from "../../scripts/sync_legal_settings";
import { DEFAULT_GLOBAL } from "../../payments/src/settings_registry";

const ROOT = path.resolve(import.meta.dirname, "../..");
const VALUES = { "storefront.seller_name": "ExpanPress LLC", "delivery.refund_window_days": "30", "delivery.link_ttl_days": "10" };

describe("legal pages follow the settings", () => {
  it("the committed pages match the default settings", () => {
    expect(syncLegalPages(ROOT, true, legalSettingValues(DEFAULT_GLOBAL))).toEqual([]);
  });

  it("a changed seller, refund window and link lifetime reach every page, and check mode writes nothing", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "legal-"));
    for (const t of LEGAL_SETTING_TARGETS) cpSync(path.join(ROOT, t.path), path.join(tmp, t.path));
    expect(syncLegalPages(tmp, true, VALUES)).toHaveLength(LEGAL_SETTING_TARGETS.length);
    const text = (rel: string) => readFileSync(path.join(tmp, rel), "utf8").replace(/<[^>]+>/g, "");
    expect(text("web/public/books/legal/terms.html")).toContain("within 14 days of purchase");
    syncLegalPages(tmp, false, VALUES);
    const terms = text("web/public/books/legal/terms.html");
    expect(terms).toContain("within 30 days of purchase");
    expect(terms).toContain("valid for 10 days");
    expect(terms).toContain("ExpanPress LLC is the seller unless");
    expect(text("web/public/books/legal/refund-policy.html")).not.toMatch(/14[ -]day/);
    expect(syncLegalPages(tmp, true, VALUES)).toEqual([]);
  });

  it("refuses an unknown key and a page that lost a tagged value", () => {
    expect(() => syncLegalSettings('<span data-setting="nope">x</span>', VALUES)).toThrow("unknown data-setting key 'nope'");
    const tmp = mkdtempSync(path.join(tmpdir(), "legal-"));
    for (const t of LEGAL_SETTING_TARGETS) cpSync(path.join(ROOT, t.path), path.join(tmp, t.path));
    writeFileSync(path.join(tmp, LEGAL_SETTING_TARGETS[0].path), "<main></main>");
    expect(() => syncLegalPages(tmp, true, VALUES)).toThrow("missing data-setting");
  });
});
