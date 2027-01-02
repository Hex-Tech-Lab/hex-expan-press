import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ delivery: vi.fn<() => string[]>(), marking: vi.fn<() => string[]>(), loaded: vi.fn() }));
vi.mock("../../../../payments/src/delivery_gaps.ts", () => ({ deliveryGaps: h.delivery }));
vi.mock("../marking_setup.ts", () => {
  h.loaded();
  return { markingSetupGaps: h.marking };
});

import { GLOBAL } from "../../../../payments/src/settings_registry.ts";
import { saleSetupGaps } from "../sale_setup.ts";

const before = GLOBAL.watermark.enabled;
beforeEach(() => {
  h.delivery.mockReset().mockReturnValue(["DUB_API_KEY is not set"]);
  h.marking.mockReset().mockReturnValue(["QSTASH_TOKEN is not set"]);
  vi.stubEnv("VERCEL_ENV", "production");
});
afterEach(() => {
  GLOBAL.watermark.enabled = before;
  vi.unstubAllEnvs();
});

describe("what a site lacks before it takes money", () => {
  it("without marked copies their settings are not asked for, and the PDF library is not loaded", async () => {
    GLOBAL.watermark.enabled = false;
    await expect(saleSetupGaps()).resolves.toEqual(["DUB_API_KEY is not set"]);
    expect(h.loaded).not.toHaveBeenCalled();
  });

  it("with marked copies the gaps of both are named at once", async () => {
    GLOBAL.watermark.enabled = true;
    await expect(saleSetupGaps()).resolves.toEqual(["DUB_API_KEY is not set", "QSTASH_TOKEN is not set"]);
  });

  it("with marked copies and everything there, nothing is missing", async () => {
    GLOBAL.watermark.enabled = true;
    h.delivery.mockReturnValue([]);
    h.marking.mockReturnValue([]);
    await expect(saleSetupGaps()).resolves.toEqual([]);
  });

  it("asks nothing about marked copies on a developer's computer", async () => {
    GLOBAL.watermark.enabled = true;
    vi.stubEnv("VERCEL_ENV", undefined);
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("AWS_LAMBDA_FUNCTION_NAME", "");
    h.delivery.mockReturnValue([]);
    await expect(saleSetupGaps()).resolves.toEqual([]);
    expect(h.marking).not.toHaveBeenCalled();
  });
});
