// Booking switches (docs/specs/payment-environment-switches.md). One test per row of the section 4 matrix, plus the
// no-inference rule, the identity check (I1), and per-environment env overrides. Every case clears the PAYMENTS_* and
// SUPABASE_URL env first, so no case depends on a developer's local global.json or .env.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PRODUCTION_SUPABASE_REF, absentBookingKey, bookingAllowed, reportAbsentBookingKey, resolveBookingSwitches, sandboxDatabaseMatches, sandboxRefusalCause } from "../src/settings_registry";

// The fault reporter sends to @sentry/node. The spy lets the absent-key cases assert the Sentry event itself.
const sentry = vi.hoisted(() => ({ captureException: vi.fn() }));
vi.mock("@sentry/node", () => ({ captureException: sentry.captureException }));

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

describe("one universal rule: VERCEL_ENV does not decide sandbox (ADR-0078)", () => {
  for (const env of ["production", "preview", "development", "Production", "staging", ""]) {
    it(`VERCEL_ENV=${JSON.stringify(env)} allows a sandbox sale with S2 on and I1 matched to the test ref`, () => {
      vi.stubEnv("VERCEL_ENV", env);
      expect(decide("sandbox", registry(true, false, SANDBOX_REF), SUPABASE_FOR(SANDBOX_REF))).toBe(true);
    });
  }

  for (const env of ["production", "preview", "development", "", undefined]) {
    it(`refuses a sandbox sale against the production ref, whatever I1 says (VERCEL_ENV=${JSON.stringify(env)})`, () => {
      vi.stubEnv("VERCEL_ENV", env as string);
      vi.stubEnv("NODE_ENV", "test");
      expect(decide("sandbox", registry(true, false, PRODUCTION_SUPABASE_REF), SUPABASE_FOR(PRODUCTION_SUPABASE_REF))).toBe(false);
      expect(decide("sandbox", registry(true, false, SANDBOX_REF), SUPABASE_FOR(PRODUCTION_SUPABASE_REF))).toBe(false);
    });
  }

  it("the production ref is refused even when SUPABASE_URL matches it and I1 names it", () => {
    vi.stubEnv("SUPABASE_URL", SUPABASE_FOR(PRODUCTION_SUPABASE_REF));
    expect(sandboxDatabaseMatches(PRODUCTION_SUPABASE_REF)).toBe(false);
    expect(decide("sandbox", registry(true, false, PRODUCTION_SUPABASE_REF), SUPABASE_FOR(PRODUCTION_SUPABASE_REF))).toBe(false);
  });

  it("a registry ref equal to the production ref is named sandbox_database_production, not a generic mismatch", () => {
    vi.stubEnv("SUPABASE_URL", SUPABASE_FOR(PRODUCTION_SUPABASE_REF));
    const sw = resolveBookingSwitches(registry(true, false, PRODUCTION_SUPABASE_REF));
    expect(sandboxRefusalCause(sw)).toBe("sandbox_database_production");
  });

  it("NODE_ENV=production with VERCEL_ENV unset still allows a sandbox sale when S2 and I1 match the test ref", () => {
    vi.stubEnv("VERCEL_ENV", "");
    vi.stubEnv("NODE_ENV", "production");
    expect(decide("sandbox", registry(true, false, SANDBOX_REF), SUPABASE_FOR(SANDBOX_REF))).toBe(true);
  });

  it("a live sale is unaffected by VERCEL_ENV and still needs only S3", () => {
    vi.stubEnv("VERCEL_ENV", "production");
    expect(decide("live", registry(false, true, SANDBOX_REF), SUPABASE_FOR(OTHER_REF))).toBe(true);
  });
});

describe("strict parsing (audit findings, 2026-12-10)", () => {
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
});

describe("I1 identity check", () => {
  it("empty registry ref refuses", () => {
    expect(sandboxDatabaseMatches("")).toBe(false);
  });

  it("missing SUPABASE_URL refuses", () => {
    vi.stubEnv("SUPABASE_URL", "");
    expect(sandboxDatabaseMatches(SANDBOX_REF)).toBe(false);
  });

  it("invalid SUPABASE_URL refuses without its own Sentry event (the refusing seam reports the booking once)", () => {
    vi.stubEnv("SUPABASE_URL", "not a url");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    sentry.captureException.mockClear();
    expect(sandboxDatabaseMatches(SANDBOX_REF)).toBe(false);
    expect(sentry.captureException).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("SUPABASE_URL is not a valid URL"));
    warn.mockRestore();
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

// PR1 convergence item 1: no value for the two switches lives in code. A key absent from the settings source (and not set in env)
// reads as OFF, refuses the booking, and is reported to Sentry at error level, naming the key. Only the key the mode consults is reported.
describe("absent booking key is refused and reported (no default in code)", () => {
  const absent = (payments: Partial<Payments>): Payments => payments as unknown as Payments;

  beforeEach(() => {
    sentry.captureException.mockClear();
  });

  it("a registry with no switch keys resolves both switches OFF, with no value taken from code", () => {
    const switches = resolveBookingSwitches(absent({ sandbox_database_ref: SANDBOX_REF }));
    expect(switches).toEqual({ sandboxCheckoutEnabled: false, liveBookingEnabled: false, sandboxDatabaseRef: SANDBOX_REF });
  });

  it("bookingAllowed is a pure predicate: a sandbox booking with S2 absent is refused and sends no Sentry event", () => {
    const switches = resolveBookingSwitches(absent({ live_booking_enabled: true, sandbox_database_ref: SANDBOX_REF }));
    vi.stubEnv("SUPABASE_URL", SUPABASE_FOR(SANDBOX_REF));
    expect(bookingAllowed("sandbox", switches)).toBe(false);
    expect(sentry.captureException).not.toHaveBeenCalled();
  });

  it("bookingAllowed is a pure predicate: a live booking with S3 absent is refused and sends no Sentry event", () => {
    const switches = resolveBookingSwitches(absent({ sandbox_checkout_enabled: true, sandbox_database_ref: SANDBOX_REF }));
    expect(bookingAllowed("live", switches)).toBe(false);
    expect(sentry.captureException).not.toHaveBeenCalled();
  });

  it("absentBookingKey names the key only for the mode's own switch, and only when env and registry both leave it unset", () => {
    expect(absentBookingKey("sandbox", absent({ live_booking_enabled: true }))).toBe("sandbox_checkout_enabled");
    expect(absentBookingKey("live", absent({ sandbox_checkout_enabled: true }))).toBe("live_booking_enabled");
    expect(absentBookingKey("sandbox", absent({ sandbox_checkout_enabled: false }))).toBeNull();
    expect(absentBookingKey("gated", absent({}))).toBeNull();
    vi.stubEnv("PAYMENTS_SANDBOX_CHECKOUT_ENABLED", "true");
    expect(absentBookingKey("sandbox", absent({}))).toBeNull();
  });

  it("reportAbsentBookingKey sends exactly one Sentry event at error level, naming the key", () => {
    reportAbsentBookingKey("live_booking_enabled");
    expect(sentry.captureException).toHaveBeenCalledTimes(1);
    const [reported, options] = sentry.captureException.mock.calls[0] as [Error, { level: string; tags: Record<string, string> }];
    expect(reported.message).toContain("payments.live_booking_enabled");
    expect(options).toMatchObject({ level: "error", tags: { area: "settings_registry.booking", path: "booking_key_absent", key: "payments.live_booking_enabled" } });
  });

  it("a sandbox booking does not report the unrelated S3 key, even when S3 is absent", () => {
    const switches = resolveBookingSwitches(absent({ sandbox_checkout_enabled: false, sandbox_database_ref: SANDBOX_REF }));
    expect(bookingAllowed("sandbox", switches)).toBe(false);
    expect(sentry.captureException).not.toHaveBeenCalled();
  });

  it("an env value wins over an absent registry key, so nothing is reported", () => {
    vi.stubEnv("PAYMENTS_LIVE_BOOKING_ENABLED", "true");
    const switches = resolveBookingSwitches(absent({ sandbox_database_ref: SANDBOX_REF }));
    expect(switches.liveBookingEnabled).toBe(true);
    expect(bookingAllowed("live", switches)).toBe(true);
    expect(sentry.captureException).not.toHaveBeenCalled();
  });
});
