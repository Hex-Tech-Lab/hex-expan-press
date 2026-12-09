// Booking switches (docs/specs/payment-environment-switches.md). One test per row of the section 4 matrix, plus the
// no-inference rule, the identity check (I1), and per-environment env overrides. Every case clears the PAYMENTS_* and
// SUPABASE_URL env first, so no case depends on a developer's local global.json or .env.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bookingAllowed, resolveBookingSwitches, sandboxDatabaseMatches } from "../src/settings_registry";

const SANDBOX_REF = "sbxunittest";
const OTHER_REF = "produnittest";
const SUPABASE_FOR = (ref: string) => `https://${ref}.supabase.co`;

type Payments = { sandbox_checkout_enabled: boolean; live_booking_enabled: boolean; sandbox_database_ref: string };

function registry(s2: boolean, s3: boolean, ref: string): Payments {
  return { sandbox_checkout_enabled: s2, live_booking_enabled: s3, sandbox_database_ref: ref };
}

beforeEach(() => {
  vi.stubEnv("PAYMENTS_SANDBOX_CHECKOUT_ENABLED", "");
  vi.stubEnv("PAYMENTS_LIVE_BOOKING_ENABLED", "");
  vi.stubEnv("PAYMENTS_SANDBOX_DATABASE_REF", "");
  vi.stubEnv("SUPABASE_URL", "");
  vi.stubEnv("VERCEL_ENV", "");
  vi.stubEnv("NODE_ENV", "test");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function decide(mode: string | null, payments: Payments, supabaseUrl: string): boolean {
  vi.stubEnv("SUPABASE_URL", supabaseUrl);
  return bookingAllowed(mode, resolveBookingSwitches(payments));
}

describe("booking matrix (spec section 4): every row", () => {
  it("row 1: S2 off, S3 off, sandbox sale -> refuse (any database)", () => {
    expect(decide("sandbox", registry(false, false, SANDBOX_REF), SUPABASE_FOR(SANDBOX_REF))).toBe(false);
  });

  it("row 2: S2 on, I1 mismatch, S3 off, sandbox sale -> refuse", () => {
    expect(decide("sandbox", registry(true, false, SANDBOX_REF), SUPABASE_FOR(OTHER_REF))).toBe(false);
  });

  it("row 3: S2 on, I1 matches, S3 off, sandbox sale -> book", () => {
    expect(decide("sandbox", registry(true, false, SANDBOX_REF), SUPABASE_FOR(SANDBOX_REF))).toBe(true);
  });

  it("row 4 (amended, see spec section 4 note): S2 off, S3 on, live sale -> book; live needs S3 only", () => {
    expect(decide("live", registry(false, true, SANDBOX_REF), SUPABASE_FOR(OTHER_REF))).toBe(true);
  });

  it("row 5: S2 on, S3 on, live sale -> book (S3 on is a launch act)", () => {
    expect(decide("live", registry(true, true, SANDBOX_REF), SUPABASE_FOR(SANDBOX_REF))).toBe(true);
  });

  it("row 6: S3 off, live sale -> refuse, whatever S2 and I1 say", () => {
    expect(decide("live", registry(true, false, SANDBOX_REF), SUPABASE_FOR(SANDBOX_REF))).toBe(false);
    expect(decide("live", registry(false, false, ""), SUPABASE_FOR(OTHER_REF))).toBe(false);
  });

  it("row 7: mode missing or unknown -> refuse, whatever the switches say", () => {
    const all = registry(true, true, SANDBOX_REF);
    expect(decide(null, all, SUPABASE_FOR(SANDBOX_REF))).toBe(false);
    expect(decide(undefined as unknown as string, all, SUPABASE_FOR(SANDBOX_REF))).toBe(false);
    expect(decide("test", all, SUPABASE_FOR(SANDBOX_REF))).toBe(false);
  });
});

describe("no inference from the runtime", () => {
  it("VERCEL_ENV=preview with no sandbox ref refuses a sandbox sale even when S2 is on", () => {
    vi.stubEnv("VERCEL_ENV", "preview");
    expect(decide("sandbox", registry(true, false, ""), SUPABASE_FOR(SANDBOX_REF))).toBe(false);
  });

  it("NODE_ENV=test alone does not book a sandbox sale while S2 is off", () => {
    vi.stubEnv("NODE_ENV", "test");
    expect(decide("sandbox", registry(false, false, SANDBOX_REF), SUPABASE_FOR(SANDBOX_REF))).toBe(false);
  });
});

describe("production refusal (a guard, never a grant)", () => {
  it("VERCEL_ENV=production refuses a sandbox sale even with S2 on and I1 matched", () => {
    vi.stubEnv("VERCEL_ENV", "production");
    expect(decide("sandbox", registry(true, false, SANDBOX_REF), SUPABASE_FOR(SANDBOX_REF))).toBe(false);
  });

  it("NODE_ENV=production with VERCEL_ENV unset refuses a sandbox sale even with S2 on and I1 matched", () => {
    vi.stubEnv("VERCEL_ENV", "");
    vi.stubEnv("NODE_ENV", "production");
    expect(decide("sandbox", registry(true, false, SANDBOX_REF), SUPABASE_FOR(SANDBOX_REF))).toBe(false);
  });

  it("the production guard does not block a live sale that S3 allows", () => {
    vi.stubEnv("VERCEL_ENV", "production");
    expect(decide("live", registry(false, true, SANDBOX_REF), SUPABASE_FOR(OTHER_REF))).toBe(true);
  });
});

describe("strict parsing and fail-closed guard (audit findings, 2026-12-10)", () => {
  it("a padded or mis-cased boolean (' true', 'TRUE') is an invalid value: off, and reported", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("PAYMENTS_SANDBOX_CHECKOUT_ENABLED", " true");
    expect(resolveBookingSwitches(registry(true, false, "")).sandboxCheckoutEnabled).toBe(false);
    vi.stubEnv("PAYMENTS_SANDBOX_CHECKOUT_ENABLED", "TRUE");
    expect(resolveBookingSwitches(registry(true, false, "")).sandboxCheckoutEnabled).toBe(false);
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  it("a whitespace-only boolean is an invalid value, not an unset one: it does not fall back to the registry", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("PAYMENTS_SANDBOX_CHECKOUT_ENABLED", "   ");
    expect(resolveBookingSwitches(registry(true, false, "")).sandboxCheckoutEnabled).toBe(false);
    err.mockRestore();
  });

  it("VERCEL_ENV with a casing typo ('Production') is refused as production", () => {
    vi.stubEnv("VERCEL_ENV", "Production");
    expect(decide("sandbox", registry(true, false, SANDBOX_REF), SUPABASE_FOR(SANDBOX_REF))).toBe(false);
  });

  it("an unknown VERCEL_ENV name is refused as production (fail closed for a refusal-only guard)", () => {
    vi.stubEnv("VERCEL_ENV", "staging");
    expect(decide("sandbox", registry(true, false, SANDBOX_REF), SUPABASE_FOR(SANDBOX_REF))).toBe(false);
  });
});

describe("I1 identity check", () => {
  it("empty registry ref refuses", () => {
    expect(sandboxDatabaseMatches("")).toBe(false);
  });

  it("missing SUPABASE_URL refuses", () => {
    vi.stubEnv("SUPABASE_URL", "");
    expect(sandboxDatabaseMatches(SANDBOX_REF)).toBe(false);
  });

  it("invalid SUPABASE_URL refuses", () => {
    vi.stubEnv("SUPABASE_URL", "not a url");
    expect(sandboxDatabaseMatches(SANDBOX_REF)).toBe(false);
  });

  it("a host that only starts with the ref refuses (exact host, not prefix)", () => {
    vi.stubEnv("SUPABASE_URL", `https://${SANDBOX_REF}.supabase.co.evil.example`);
    expect(sandboxDatabaseMatches(SANDBOX_REF)).toBe(false);
  });

  it("exact <ref>.supabase.co matches", () => {
    vi.stubEnv("SUPABASE_URL", SUPABASE_FOR(SANDBOX_REF));
    expect(sandboxDatabaseMatches(SANDBOX_REF)).toBe(true);
  });
});

describe("per-environment env overrides (preview sets these, production does not)", () => {
  it("env PAYMENTS_SANDBOX_CHECKOUT_ENABLED=true overrides a registry false", () => {
    vi.stubEnv("PAYMENTS_SANDBOX_CHECKOUT_ENABLED", "true");
    expect(resolveBookingSwitches(registry(false, false, "")).sandboxCheckoutEnabled).toBe(true);
  });

  it("env PAYMENTS_SANDBOX_CHECKOUT_ENABLED=false overrides a registry true", () => {
    vi.stubEnv("PAYMENTS_SANDBOX_CHECKOUT_ENABLED", "false");
    expect(resolveBookingSwitches(registry(true, false, "")).sandboxCheckoutEnabled).toBe(false);
  });

  it("an invalid env boolean fails closed (off), even when the registry says true", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("PAYMENTS_SANDBOX_CHECKOUT_ENABLED", "yes");
    expect(resolveBookingSwitches(registry(true, false, "")).sandboxCheckoutEnabled).toBe(false);
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  it("env PAYMENTS_LIVE_BOOKING_ENABLED=true turns S3 on for a live sale", () => {
    vi.stubEnv("PAYMENTS_LIVE_BOOKING_ENABLED", "true");
    expect(decide("live", registry(false, false, ""), SUPABASE_FOR(OTHER_REF))).toBe(true);
  });

  it("env PAYMENTS_SANDBOX_DATABASE_REF overrides the registry ref", () => {
    vi.stubEnv("PAYMENTS_SANDBOX_DATABASE_REF", SANDBOX_REF);
    expect(resolveBookingSwitches(registry(true, false, OTHER_REF)).sandboxDatabaseRef).toBe(SANDBOX_REF);
    expect(decide("sandbox", registry(true, false, OTHER_REF), SUPABASE_FOR(SANDBOX_REF))).toBe(true);
  });

  it("an unset env falls back to the registry value", () => {
    expect(resolveBookingSwitches(registry(true, false, SANDBOX_REF))).toEqual({
      sandboxCheckoutEnabled: true,
      liveBookingEnabled: false,
      sandboxDatabaseRef: SANDBOX_REF,
    });
  });
});
