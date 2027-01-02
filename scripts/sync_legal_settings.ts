import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
<<<<<<< HEAD
import { copyRowDays } from "../payments/src/sale_artifacts.ts";
=======
import { COPYRIGHT_YEAR } from "../src/config/copyright.ts";
>>>>>>> origin/cc/small-things
import { GLOBAL } from "../payments/src/settings_registry.ts";

/**
 * Writes settings values into the static legal pages, so checkout and the published policy share one source.
 * Every value sits in <span data-setting="section.key">value</span>. The web build runs this first, so a value changed in the
 * settings reaches the pages with the next deployment. `--check` reports drift and changes nothing.
 */
// `expected` is how often each value appears on the page. A lost tag would leave old text behind, so any other count is an error.
export const LEGAL_SETTING_TARGETS: ReadonlyArray<{ path: string; expected: Partial<Record<LegalSettingKey, number>> }> = [
<<<<<<< HEAD
  { path: "web/public/books/legal/terms.html", expected: { "storefront.seller_name": 11, "delivery.refund_window_days": 1, "delivery.link_ttl_days": 1 } },
  { path: "web/public/books/legal/refund-policy.html", expected: { "storefront.seller_name": 3, "delivery.refund_window_days": 6 } },
  { path: "web/public/books/legal/privacy.html", expected: { "storefront.seller_name": 5, "retention.buyer_contact_days": 2, "watermark.file_retention_days": 1, "watermark.row_retention_days": 1 } },
  { path: "web/public/books/legal/providers.html", expected: { "storefront.seller_name": 3 } },
  { path: "web/public/refund-policy.html", expected: { "storefront.seller_name": 2, "delivery.refund_window_days": 2 } },
];

export type LegalSettingKey = "storefront.seller_name" | "delivery.refund_window_days" | "delivery.link_ttl_days" | "retention.buyer_contact_days" | "watermark.file_retention_days" | "watermark.row_retention_days";
=======
  { path: "web/public/books/legal/terms.html", expected: { "storefront.seller_name": 11, "delivery.refund_window_days": 1, "delivery.link_ttl_days": 1, "storefront.copyright_year": 1 } },
  { path: "web/public/books/legal/refund-policy.html", expected: { "storefront.seller_name": 3, "delivery.refund_window_days": 6, "storefront.copyright_year": 1 } },
  { path: "web/public/books/legal/privacy.html", expected: { "storefront.seller_name": 5, "retention.buyer_contact_days": 2, "storefront.copyright_year": 1 } },
  { path: "web/public/books/legal/providers.html", expected: { "storefront.seller_name": 3, "storefront.copyright_year": 1 } },
  { path: "web/public/refund-policy.html", expected: { "storefront.seller_name": 2, "delivery.refund_window_days": 2, "storefront.copyright_year": 1 } },
  { path: "web/public/terms.html", expected: { "storefront.copyright_year": 1 } },
  { path: "web/public/privacy.html", expected: { "storefront.copyright_year": 1 } },
  { path: "web/public/legal/providers.html", expected: { "storefront.copyright_year": 1 } },
];

export type LegalSettingKey = "storefront.seller_name" | "delivery.refund_window_days" | "delivery.link_ttl_days" | "retention.buyer_contact_days" | "storefront.copyright_year";
>>>>>>> origin/cc/small-things
export type LegalSettingValues = Record<LegalSettingKey, string>;

/** Whole years as years, everything else as days, so that the page says "3 years" and not "1095 days". */
const periodText = (days: number): string => {
  if (days % 365 !== 0) return `${days} ${days === 1 ? "day" : "days"}`;
  return `${days / 365} ${days === 365 ? "year" : "years"}`;
};

export function legalSettingValues(settings: Pick<typeof GLOBAL, "storefront" | "delivery" | "retention" | "watermark"> = GLOBAL): LegalSettingValues {
  return {
    "storefront.seller_name": settings.storefront.seller_name,
    "delivery.refund_window_days": String(settings.delivery.refund_window_days),
    "delivery.link_ttl_days": String(settings.delivery.link_ttl_days),
    "retention.buyer_contact_days": periodText(settings.retention.buyer_contact_days),
<<<<<<< HEAD
    "watermark.file_retention_days": String(settings.watermark.file_retention_days),
    "watermark.row_retention_days": periodText(copyRowDays(settings)),
=======
    "storefront.copyright_year": String(COPYRIGHT_YEAR),
>>>>>>> origin/cc/small-things
  };
}

/** The loader already refuses angle brackets and quotes, so "&" (as in "A & B LLC") is the character that needs escaping. */
const escapeText = (value: string): string => value.replace(/&/g, "&amp;").replace(/</g, "&lt;");

const SETTING_TAG_RE = /(<span data-setting=")([^"]+)(">)([^<]*)(<\/span>)/g;

/** Replaces every tagged value. An unknown key throws: a page must never publish a value nobody controls. */
export function syncLegalSettings(html: string, values: LegalSettingValues): { html: string; counts: Map<string, number> } {
  const counts = new Map<string, number>();
  const next = html.replace(SETTING_TAG_RE, (_all, open: string, key: string, mid: string, _old: string, close: string) => {
    if (!Object.hasOwn(values, key)) throw new Error(`unknown data-setting key '${key}'`);
    counts.set(key, (counts.get(key) ?? 0) + 1);
    return `${open}${key}${mid}${escapeText(values[key as LegalSettingKey])}${close}`;
  });
  return { html: next, counts };
}

/** Syncs (or with checkOnly, only compares) every page. Returns the pages that differed; throws when a page lost or gained a tagged value. */
export function syncLegalPages(repoRoot: string, checkOnly: boolean, values: LegalSettingValues = legalSettingValues()): string[] {
  const changed: string[] = [];
  for (const target of LEGAL_SETTING_TARGETS) {
    const file = path.join(repoRoot, target.path);
    const raw = readFileSync(file, "utf8");
    const { html, counts } = syncLegalSettings(raw, values);
    for (const key of Object.keys(values) as LegalSettingKey[]) {
      const want = target.expected[key] ?? 0;
      const found = counts.get(key) ?? 0;
      if (found !== want) throw new Error(`${target.path}: ${found} data-setting tags for ${key}, expected ${want}`);
    }
    if (html === raw) continue;
    changed.push(target.path);
    if (!checkOnly) writeFileSync(file, html, "utf8");
  }
  return changed;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const checkOnly = process.argv.includes("--check");
  const changed = syncLegalPages(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."), checkOnly);
  console.log(changed.length === 0 ? "Legal pages match the settings." : `${checkOnly ? "Out of sync" : "Updated"}: ${changed.join(", ")}`);
  if (checkOnly && changed.length > 0) process.exitCode = 1;
}
