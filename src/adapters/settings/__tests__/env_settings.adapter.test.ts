import { describe, it, expect, afterEach, vi } from "vitest";
import { EnvSettingsAdapter } from "../env_settings.adapter";
import { ESIGN_CONFIG } from "../../../config/esign";

// B2B only: the portal settings port serves e-sign and nothing from payments (B2C).
describe("EnvSettingsAdapter (B2B e-sign)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults to the single Firma provider with no fallback, from src/config/esign.ts", async () => {
    vi.stubEnv("ESIGN_PRIMARY_PROVIDER", "");
    vi.stubEnv("ESIGN_FALLBACKS", "");
    const settings = await new EnvSettingsAdapter().getPortalSettings();
    expect(settings.esign.strategy).toEqual({
      distribution: [{ provider: ESIGN_CONFIG.primary, weight: 100 }],
      fallbacks: [],
    });
    expect(ESIGN_CONFIG.primary).toBe("firma");
  });

  it("lets deploy-time env vars override the primary and fallbacks", async () => {
    vi.stubEnv("ESIGN_PRIMARY_PROVIDER", "docusign");
    vi.stubEnv("ESIGN_FALLBACKS", "firma");
    const settings = await new EnvSettingsAdapter().getPortalSettings();
    expect(settings.esign.strategy.distribution).toEqual([{ provider: "docusign", weight: 100 }]);
    expect(settings.esign.strategy.fallbacks).toEqual(["firma"]);
  });

  it("returns no payment (B2C) settings at all", async () => {
    const settings = await new EnvSettingsAdapter().getPortalSettings();
    expect(Object.keys(settings)).toEqual(["esign"]);
    expect(settings).not.toHaveProperty("payments");
  });
});
