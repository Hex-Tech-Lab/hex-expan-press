import { afterEach, describe, expect, it, vi } from "vitest";
import { GLOBAL } from "../../../../payments/src/settings_registry.ts";
import { markingSetupGaps } from "../marking_setup.ts";

const READY: Record<string, string> = {
  BUYER_MARK_KEY: Buffer.alloc(32, 1).toString("base64"),
  R2_ACCOUNT_ID: "acc",
  R2_COPIES_ACCESS_KEY_ID: "id",
  R2_COPIES_SECRET_ACCESS_KEY: "unit-fixture",
  R2_COPIES_BUCKET_NAME: "copies",
  QSTASH_TOKEN: "unit-fixture",
};

afterEach(() => void vi.restoreAllMocks());
const capture = (on: boolean) => vi.spyOn(GLOBAL.payments, "sale_contacts_capture_enabled", "get").mockReturnValue(on);

describe("what a site needs for marked copies", () => {
  it("a site that has everything has no gap", () => {
    capture(true);
    expect(markingSetupGaps(READY)).toEqual([]);
  });

  it.each(Object.keys(READY))("%s is named when it is missing", (name) => {
    capture(true);
    const gaps = markingSetupGaps({ ...READY, [name]: " " });
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toContain(name);
  });

  it("names every gap at once, and shows no value", () => {
    capture(false);
    const gaps = markingSetupGaps({ BUYER_MARK_KEY: "too-short" });
    expect(gaps).toHaveLength(4);
    expect(gaps.join(" ")).toContain("sale_contacts_capture_enabled");
    expect(gaps.join(" ")).not.toContain("too-short");
  });
});
