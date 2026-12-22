import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, it, expect } from "vitest";
import { PAYMENT_PROVIDER_SWITCHES } from "../config/routing.ts";
import { PAYMENT_PROVIDERS, isEnabledPaymentProvider } from "../src/settings_registry";

// The committed providers fixture is what every test run reads for providers (tests/setup/providers.setup.ts). These checks keep it
// in step with the routing config, so the suites never depend on the gitignored data/settings/providers.json.
const FIXTURE = fileURLToPath(new URL("../../tests/fixtures/providers.fixture.json", import.meta.url));

describe("committed providers fixture (test settings source)", () => {
  const fixture = JSON.parse(readFileSync(FIXTURE, "utf8")) as { payments: Record<string, { enabled: unknown }> };

  it("the setup points EXPAN_SETTINGS_PROVIDERS at the committed fixture, not at disk", () => {
    expect(process.env.EXPAN_SETTINGS_PROVIDERS).toBe(readFileSync(FIXTURE, "utf8"));
  });

  it("has an entry for every provider the routing config switches, and no other", () => {
    expect(Object.keys(fixture.payments).sort()).toEqual(Object.keys(PAYMENT_PROVIDER_SWITCHES).sort());
  });

  it("every entry's enabled flag equals the routing config switch", () => {
    for (const [name, sw] of Object.entries(PAYMENT_PROVIDER_SWITCHES)) {
      expect(fixture.payments[name].enabled, name).toBe(sw.enabled);
    }
  });

  it("the registry loads the fixture: Whop is ON, and every other provider is OFF", () => {
    expect(isEnabledPaymentProvider("whop")).toBe(true);
    for (const name of Object.keys(PAYMENT_PROVIDERS)) {
      if (name !== "whop") expect(isEnabledPaymentProvider(name), name).toBe(false);
    }
  });
});
