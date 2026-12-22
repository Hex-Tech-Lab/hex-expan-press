import { describe, it, expect, vi } from "vitest";

// The providers source is the committed fixture (tests/setup/providers.setup.ts sets EXPAN_SETTINGS_PROVIDERS, which the loader
// reads before any disk file). The fs mock below is a guard: a disk providers.json would be ENOENT, so no local file can change the result.
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    // providers.json is absent in this test: a read reports ENOENT, which the loader treats as missing.
    lstatSync: (...args: Parameters<typeof actual.lstatSync>) => {
      const [p, options] = args;
      if (typeof p === "string" && p.endsWith("/providers.json")) {
        if (typeof options === "object" && options !== null && (options as { throwIfNoEntry?: boolean }).throwIfNoEntry === false) return undefined;
        throw Object.assign(new Error(`ENOENT: no such file or directory, lstat '${p}'`), { code: "ENOENT" });
      }
      return actual.lstatSync(...args);
    },
    readFileSync: (p: string, enc: BufferEncoding) => {
      if (p.endsWith("/providers.json")) {
        throw Object.assign(new Error(`ENOENT: no such file or directory, open '${p}'`), { code: "ENOENT" });
      }
      return actual.readFileSync(p, enc);
    },
  };
});

import { DEFAULT_PAYMENT_PROVIDERS, isEnabledPaymentProvider, isRegisteredPaymentProvider } from "../src/settings_registry";
import type { ProviderName } from "../src/provider";

// Every configured provider stays defined (code, route and config are kept). Only an enabled one takes sales.
const EXPECTED_ENABLED: Record<ProviderName, boolean> = {
  // Phase one is Whop alone (WAP first). Paddle is switched off and gets its own route later.
  paddle: false,
  creem: false,
  fungies: false,
  polar: false,
  lemonsqueezy: false,
  payhip: false,
  fastspring: false,
  whop: true,
};

describe("provider launch switch (committed providers fixture, local file ignored)", () => {
  it("ProviderName and EXPECTED_ENABLED cover the exact keys of DEFAULT_PAYMENT_PROVIDERS", () => {
    expect(Object.keys(EXPECTED_ENABLED).sort()).toEqual(Object.keys(DEFAULT_PAYMENT_PROVIDERS).sort());
  });

  it.each(Object.keys(EXPECTED_ENABLED) as ProviderName[])("%s is registered and the real switch matches its expected state", (name) => {
    expect(isRegisteredPaymentProvider(name)).toBe(true);
    expect(isEnabledPaymentProvider(name)).toBe(EXPECTED_ENABLED[name]);
  });

  it.each(Object.keys(EXPECTED_ENABLED) as ProviderName[])("%s defaults agree with the switch", (name) => {
    expect(DEFAULT_PAYMENT_PROVIDERS[name].enabled === true).toBe(EXPECTED_ENABLED[name]);
  });

  it("an unknown provider is neither registered nor enabled", () => {
    expect(isRegisteredPaymentProvider("nosuchprovider")).toBe(false);
    expect(isEnabledPaymentProvider("nosuchprovider")).toBe(false);
  });
});
