import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GLOBAL } from "../payments/src/settings_registry.ts";

/**
 * Writes settings values into the static legal pages, so checkout and the published policy share one source.
 * Every value sits in <span data-setting="section.key">value</span>. The web build runs this first, so a value changed in the
 * settings reaches the pages with the next deployment. `--check` reports drift and changes nothing.
 */
export const LEGAL_SETTING_TARGETS: ReadonlyArray<{ path: string; expected: readonly LegalSettingKey[] }> = [
  { path: "web/public/books/legal/terms.html", expected: ["storefront.seller_name", "delivery.refund_window_days", "delivery.link_ttl_days"] },
  { path: "web/public/books/legal/refund-policy.html", expected: ["storefront.seller_name", "delivery.refund_window_days"] },
  { path: "web/public/books/legal/privacy.html", expected: ["storefront.seller_name"] },
  { path: "web/public/books/legal/providers.html", expected: ["storefront.seller_name"] },
  { path: "web/public/refund-policy.html", expected: ["delivery.refund_window_days"] },
];

export type LegalSettingKey = "storefront.seller_name" | "delivery.refund_window_days" | "delivery.link_ttl_days";
export type LegalSettingValues = Record<LegalSettingKey, string>;

export function legalSettingValues(settings: Pick<typeof GLOBAL, "storefront" | "delivery"> = GLOBAL): LegalSettingValues {
  return {
    "storefront.seller_name": settings.storefront.seller_name,
    "delivery.refund_window_days": String(settings.delivery.refund_window_days),
    "delivery.link_ttl_days": String(settings.delivery.link_ttl_days),
  };
}

const SETTING_TAG_RE = /(<span data-setting=")([^"]+)(">)([^<]*)(<\/span>)/g;

/** Replaces every tagged value. An unknown key throws: a page must never publish a value nobody controls. */
export function syncLegalSettings(html: string, values: LegalSettingValues): { html: string; keys: Set<string> } {
  const keys = new Set<string>();
  const next = html.replace(SETTING_TAG_RE, (_all, open: string, key: string, mid: string, _old: string, close: string) => {
    if (!Object.hasOwn(values, key)) throw new Error(`unknown data-setting key '${key}'`);
    keys.add(key);
    return `${open}${key}${mid}${values[key as LegalSettingKey]}${close}`;
  });
  return { html: next, keys };
}

/** Syncs (or with checkOnly, only compares) every page. Returns the pages that differed; throws when a page lost an expected key. */
export function syncLegalPages(repoRoot: string, checkOnly: boolean, values: LegalSettingValues = legalSettingValues()): string[] {
  const changed: string[] = [];
  for (const target of LEGAL_SETTING_TARGETS) {
    const file = path.join(repoRoot, target.path);
    const raw = readFileSync(file, "utf8");
    const { html, keys } = syncLegalSettings(raw, values);
    const missing = target.expected.filter((key) => !keys.has(key));
    if (missing.length > 0) throw new Error(`${target.path}: missing data-setting for ${missing.join(", ")}`);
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
