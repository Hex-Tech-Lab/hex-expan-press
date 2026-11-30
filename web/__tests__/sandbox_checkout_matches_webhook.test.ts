import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TEST_SUPABASE_PROJECT_REF } from "../../payments/src/settings_registry";

// Audit F-07: the storefront and checkout route offered sandbox checkout in every non-production runtime, but the
// Fungies webhook records a sandbox (testMode) sale only on a Vercel preview with the test Supabase project. A buyer could
// pay for a product whose sale the webhook then refuses. The one rule must be shared: sandbox checkout is offered only
// where the webhook would record the sale.

vi.mock("server-only", () => ({}));
vi.mock("../../payments/src/settings_registry", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../payments/src/settings_registry")>();
  return {
    ...real,
    GLOBAL: { ...real.GLOBAL, payments: { ...real.GLOBAL.payments, sandbox_checkout_enabled: true } },
  };
});

import { sandboxAllowed } from "../src/lib/sandbox-checkout";

const TEST_HOST = `https://${TEST_SUPABASE_PROJECT_REF}.supabase.co`;
const SAVED = { VERCEL_ENV: process.env.VERCEL_ENV, SUPABASE_URL: process.env.SUPABASE_URL };

describe("sandboxAllowed matches the webhook's sandbox-sales rule", () => {
  beforeEach(() => {
    process.env.SUPABASE_URL = TEST_HOST;
  });
  afterEach(() => {
    process.env.VERCEL_ENV = SAVED.VERCEL_ENV;
    process.env.SUPABASE_URL = SAVED.SUPABASE_URL;
  });

  it("is true on a Vercel preview connected to the test Supabase project (where the webhook records the sale)", () => {
    process.env.VERCEL_ENV = "preview";
    expect(sandboxAllowed()).toBe(true);
  });

  it("is false in a development runtime, even with the sandbox flag on: the webhook refuses that sale", () => {
    process.env.VERCEL_ENV = "development";
    expect(sandboxAllowed()).toBe(false);
  });

  it("is false on a preview that is not connected to the test Supabase project", () => {
    process.env.VERCEL_ENV = "preview";
    process.env.SUPABASE_URL = "https://example-other.supabase.co";
    expect(sandboxAllowed()).toBe(false);
  });
});
