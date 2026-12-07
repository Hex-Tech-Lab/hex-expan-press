import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The Sentry Node SDK is mocked so no network is used. The helper's own behaviour is what is under test.
const { init, captureException, flush } = vi.hoisted(() => ({
  init: vi.fn(),
  captureException: vi.fn(),
  flush: vi.fn(),
}));
vi.mock("@sentry/node", () => ({ init, captureException, flush }));

// The registry reads data/settings/global.json from disk. fsOverride lets one test load a different flush budget;
// every other read passes through to the real filesystem.
const { fsOverride } = vi.hoisted(() => ({ fsOverride: { globalJson: null as string | null } }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const overridden = (p: unknown): boolean =>
    fsOverride.globalJson !== null && /[\\/]data[\\/]settings[\\/]global\.json$/.test(String(p));
  return {
    ...actual,
    existsSync: (p: string) => overridden(p) || actual.existsSync(p),
    readFileSync: (p: string, enc: BufferEncoding) =>
      overridden(p) ? (fsOverride.globalJson as string) : actual.readFileSync(p, enc),
  };
});

import { GLOBAL } from "../../payments/src/settings_registry.ts";

const FAKE_DSN = "https://fake-public-key@example.test/1";
const ORIGINAL_DSN = process.env.SCRIPT_SENTRY_DSN;

async function loadHelper() {
  // The helper keeps a module-level "initialised" flag, so each test gets a fresh module instance.
  vi.resetModules();
  return (await import("../script_sentry.ts")).reportScriptFailure;
}

describe("reportScriptFailure", () => {
  beforeEach(() => {
    init.mockReset();
    captureException.mockReset();
    flush.mockReset().mockResolvedValue(true);
    vi.spyOn(console, "error").mockImplementation(() => {});
    delete process.env.SCRIPT_SENTRY_DSN;
  });

  afterEach(() => {
    if (ORIGINAL_DSN === undefined) delete process.env.SCRIPT_SENTRY_DSN;
    else process.env.SCRIPT_SENTRY_DSN = ORIGINAL_DSN;
    vi.restoreAllMocks();
  });

  it("with no DSN, writes a loud stderr line and does not init or capture", async () => {
    const report = await loadHelper();
    await report(new Error("boom"), "demo_script");
    expect(console.error).toHaveBeenCalledWith(
      "[sentry] SCRIPT_SENTRY_DSN not set; failure not reported to Sentry: demo_script",
    );
    expect(init).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
    expect(flush).not.toHaveBeenCalled();
  });

  it("with a whitespace-only DSN, is treated as unset", async () => {
    process.env.SCRIPT_SENTRY_DSN = "   ";
    const report = await loadHelper();
    await report(new Error("boom"), "demo_script");
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("SCRIPT_SENTRY_DSN not set"));
    expect(init).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it("with a DSN, inits the SDK once, captures the error with the script tag, and flushes with the registry timeout", async () => {
    process.env.SCRIPT_SENTRY_DSN = FAKE_DSN;
    const report = await loadHelper();
    const error = new Error("boom");
    await report(error, "demo_script");
    expect(init).toHaveBeenCalledTimes(1);
    expect(init).toHaveBeenCalledWith({ dsn: FAKE_DSN });
    expect(captureException).toHaveBeenCalledWith(error, { tags: { script: "demo_script" } });
    expect(flush).toHaveBeenCalledWith(GLOBAL.script_sentry.flush_timeout_ms);
    // The registry may print its own fallback warnings on import (data/settings is gitignored); only the helper's lines count here.
    const sentryLines = vi.mocked(console.error).mock.calls.filter(([line]) => String(line).startsWith("[sentry]"));
    expect(sentryLines).toEqual([]);
  });

  it("initialises the SDK only once across repeated failures", async () => {
    process.env.SCRIPT_SENTRY_DSN = FAKE_DSN;
    const report = await loadHelper();
    await report(new Error("first"), "demo_script");
    await report(new Error("second"), "demo_script");
    expect(init).toHaveBeenCalledTimes(1);
    expect(captureException).toHaveBeenCalledTimes(2);
  });

  it("when the flush does not complete, writes a loud stderr line", async () => {
    process.env.SCRIPT_SENTRY_DSN = FAKE_DSN;
    flush.mockResolvedValue(false);
    const report = await loadHelper();
    await report(new Error("boom"), "demo_script");
    expect(console.error).toHaveBeenCalledWith(
      `[sentry] flush did not complete within ${GLOBAL.script_sentry.flush_timeout_ms} ms: demo_script`,
    );
  });

  it("flushes with the timeout from the loaded registry, not the default", async () => {
    fsOverride.globalJson = JSON.stringify({ script_sentry: { flush_timeout_ms: 1234 } });
    try {
      process.env.SCRIPT_SENTRY_DSN = FAKE_DSN;
      const report = await loadHelper();
      await report(new Error("boom"), "demo_script");
      expect(flush).toHaveBeenCalledWith(1234);
      expect(flush).not.toHaveBeenCalledWith(2000);
    } finally {
      fsOverride.globalJson = null;
    }
  });
});
