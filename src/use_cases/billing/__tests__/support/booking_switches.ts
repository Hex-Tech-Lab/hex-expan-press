// Test fixture for the booking switches (docs/specs/payment-environment-switches.md, section 3). The shared billing engine
// refuses a live sale unless S3 is on, and a sandbox sale unless S2 is on and the I1 identity matches. A suite whose cases
// model a launched live product and an active sandbox database calls bookingSwitchesOn() at its top level. A case that needs
// a switch off stubs that variable to "" itself.
import { afterEach, beforeEach, vi } from "vitest";

export const FIXTURE_SANDBOX_REF = "unitchk";

export function bookingSwitchesOn(): void {
  beforeEach(() => {
    vi.stubEnv("PAYMENTS_LIVE_BOOKING_ENABLED", "true");
    vi.stubEnv("PAYMENTS_SANDBOX_CHECKOUT_ENABLED", "true");
    vi.stubEnv("PAYMENTS_SANDBOX_DATABASE_REF", FIXTURE_SANDBOX_REF);
    vi.stubEnv("SUPABASE_URL", `https://${FIXTURE_SANDBOX_REF}.supabase.co`);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });
}
