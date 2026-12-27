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
  QSTASH_CURRENT_SIGNING_KEY: "unit-fixture",
  QSTASH_NEXT_SIGNING_KEY: "unit-fixture",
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

  it.each([
    ["retention.buyer_contact_days", 7, 1],
    ["retention.buyer_contact_days", 8, 0],
    ["watermark.job_budget_ms", 300_000, 1],
    ["watermark.job_budget_ms", 299_999, 0],
  ] as const)("%s of %i gives %i gaps beside a link of 7 days and a lock of 300 s", (name, value, count) => {
    capture(true);
    vi.spyOn(GLOBAL.delivery, "link_ttl_days", "get").mockReturnValue(7);
    vi.spyOn(GLOBAL.payments, "webhook_lock_ttl_seconds", "get").mockReturnValue(300);
    if (name === "retention.buyer_contact_days") vi.spyOn(GLOBAL.retention, "buyer_contact_days", "get").mockReturnValue(value);
    else vi.spyOn(GLOBAL.watermark, "job_budget_ms", "get").mockReturnValue(value);
    const gaps = markingSetupGaps(READY);
    expect(gaps).toHaveLength(count);
    if (count) expect(gaps[0]).toContain(name);
  });

  it("refuses a key with a wrong character in it, which would silently be another key", () => {
    capture(true);
    expect(markingSetupGaps({ ...READY, BUYER_MARK_KEY: `${READY.BUYER_MARK_KEY.slice(0, 5)}*${READY.BUYER_MARK_KEY.slice(5)}` })).toEqual(["BUYER_MARK_KEY is missing or is not 32 bytes as base64"]);
  });

  it("names every gap at once, and shows no value", () => {
    capture(false);
    const gaps = markingSetupGaps({ BUYER_MARK_KEY: "too-short" });
    expect(gaps).toHaveLength(6);
    expect(gaps.join(" ")).toContain("sale_contacts_capture_enabled");
    expect(gaps.join(" ")).not.toContain("too-short");
  });
});
