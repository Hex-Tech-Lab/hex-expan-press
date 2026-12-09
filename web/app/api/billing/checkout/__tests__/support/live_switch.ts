// Test fixture for the live booking switch S3 (docs/specs/payment-environment-switches.md, section 3).
// Checkout refuses a live product while payments.live_booking_enabled is off. A suite whose cases model a launched live
// product calls launchedLiveSwitch() at its top level, which turns S3 on for each of its tests and clears it afterwards.
// A case that needs the switch off stubs PAYMENTS_LIVE_BOOKING_ENABLED to "" itself.
import { afterEach, beforeEach, vi } from "vitest";

export function launchedLiveSwitch(): void {
  beforeEach(() => {
    vi.stubEnv("PAYMENTS_LIVE_BOOKING_ENABLED", "true");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });
}
