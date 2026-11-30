// RCA: `key in value` throws TypeError when value is a truthy scalar (string, number, boolean), and the settings
// loaders only guarded `!value`. A malformed scalar in global.json then crashed the loader. The loaders now test
// keys with Object.hasOwn, which never throws on a primitive. A scalar in place of a section must behave like an
// absent section: the same defaults, no throw.
import { describe, expect, it } from "vitest";
import {
  loadAdminSection,
  loadBookPreviewSection,
  loadBrandingSection,
  loadDeliverySection,
  loadEmailSection,
  loadLandingSection,
  loadPaymentsSection,
  loadStorefrontSection,
  loadUsageWatchSection,
} from "../src/settings_registry.ts";

const SECTION_LOADERS: Record<string, (raw: unknown) => unknown> = {
  payments: (raw) => loadPaymentsSection(raw as Record<string, unknown> | undefined),
  storefront: (raw) => loadStorefrontSection(raw as Record<string, unknown> | undefined),
  book_preview: (raw) => loadBookPreviewSection(raw as Record<string, unknown> | undefined),
  admin: (raw) => loadAdminSection(raw as Record<string, unknown> | undefined),
  delivery: (raw) => loadDeliverySection(raw as Record<string, unknown> | undefined),
  email: (raw) => loadEmailSection(raw as Record<string, unknown> | undefined),
  branding: (raw) => loadBrandingSection(raw as Record<string, unknown> | undefined),
  landing: (raw) => loadLandingSection(raw as Record<string, unknown> | undefined),
  usage_watch: (raw) => loadUsageWatchSection(raw as Record<string, unknown> | undefined),
};

const SCALARS: unknown[] = ["oops", 42, true];

describe("settings sections: a scalar in place of a section loads the defaults", () => {
  for (const [name, load] of Object.entries(SECTION_LOADERS)) {
    for (const scalar of SCALARS) {
      it(`${name} ignores a ${typeof scalar} value without throwing`, () => {
        expect(() => load(scalar)).not.toThrow();
        expect(load(scalar)).toEqual(load(undefined));
      });
    }
  }
});
