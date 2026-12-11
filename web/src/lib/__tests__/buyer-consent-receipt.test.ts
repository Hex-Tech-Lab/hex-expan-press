import { describe, expect, it, vi } from "vitest";
import {
  buildBuyerConsentReceipts,
  ConsentReceiptRowsSchema,
  ConsentReceiptWriteError,
  NOTICE_CONSENT_KIND,
  persistBuyerConsentReceipts,
  type ConsentReceiptRow,
} from "../buyer-consent-receipt";

// Test fixture: a text version and purpose stand in for the settings-registry values the route passes in.
const validRows = (): ConsentReceiptRow[] =>
  buildBuyerConsentReceipts({
    saleIntentId: "intent-1",
    productId: "product-1",
    provider: "paddle",
    recordedAtMs: 1_765_500_000_000,
    notice: { textVersion: "v1", purpose: "purchase notice" },
    marketing: { textVersion: "v1", purpose: "marketing", optedIn: false },
  });

function fakeSupabase(result: { data: unknown; error: { message: string } | null }) {
  const select = vi.fn(async () => result);
  const insert = vi.fn(() => ({ select }));
  const from = vi.fn(() => ({ insert }));
  return { supabase: { from } as never, from, insert };
}

describe("ConsentReceiptRowsSchema", () => {
  it("accepts the rows the builder produces", () => {
    expect(ConsentReceiptRowsSchema.safeParse(validRows()).success).toBe(true);
  });

  it("refuses an empty batch, a missing sale intent, a refusal written as granted false, and a bad consent kind", () => {
    expect(ConsentReceiptRowsSchema.safeParse([]).success).toBe(false);

    const noIntent = validRows();
    (noIntent[0] as unknown as Record<string, unknown>).sale_intent_id = "";
    expect(ConsentReceiptRowsSchema.safeParse(noIntent).success).toBe(false);

    const refused = validRows();
    (refused[0] as unknown as Record<string, unknown>).granted = false;
    expect(ConsentReceiptRowsSchema.safeParse(refused).success).toBe(false);

    const badKind = validRows();
    (badKind[0] as unknown as Record<string, unknown>).consent_kind = "bundled_checkbox";
    expect(ConsentReceiptRowsSchema.safeParse(badKind).success).toBe(false);
  });

  it("refuses a non-integer or negative moment of consent", () => {
    const fractional = validRows();
    fractional[0].recorded_at_ms = 1.5;
    expect(ConsentReceiptRowsSchema.safeParse(fractional).success).toBe(false);

    const negative = validRows();
    negative[0].recorded_at_ms = -1;
    expect(ConsentReceiptRowsSchema.safeParse(negative).success).toBe(false);
  });
});

describe("persistBuyerConsentReceipts validation", () => {
  it("throws ConsentReceiptWriteError and never calls the database for a malformed row", async () => {
    const { supabase, from } = fakeSupabase({ data: [], error: null });
    const bad = validRows();
    (bad[0] as unknown as Record<string, unknown>).sale_intent_id = "";

    await expect(persistBuyerConsentReceipts(supabase, bad)).rejects.toBeInstanceOf(ConsentReceiptWriteError);
    expect(from).not.toHaveBeenCalled();
  });

  it("inserts valid rows and returns the stored notice receipt", async () => {
    const { supabase, insert } = fakeSupabase({
      data: [{ id: "r1", consent_kind: NOTICE_CONSENT_KIND }],
      error: null,
    });

    const stored = await persistBuyerConsentReceipts(supabase, validRows().slice(0, 1));
    expect(stored).toEqual([{ id: "r1", consent_kind: NOTICE_CONSENT_KIND }]);
    expect(insert).toHaveBeenCalledTimes(1);
  });
});
