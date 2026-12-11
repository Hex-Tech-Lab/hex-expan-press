import { describe, expect, it, vi } from "vitest";
import {
  buildBuyerConsentReceipts,
  ConsentReceiptRowsSchema,
  ConsentReceiptValidationError,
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

  it("refuses a blank or whitespace-only sale intent, product or provider, as the table's btrim check does", () => {
    for (const field of ["sale_intent_id", "product_id", "provider"] as const) {
      for (const blank of ["", "   ", "\t"]) {
        const rows = validRows();
        rows[0][field] = blank;
        expect(ConsentReceiptRowsSchema.safeParse(rows).success, `${field} ${JSON.stringify(blank)}`).toBe(false);
      }
    }
  });

  it("refuses a non-integer, zero or negative moment of consent", () => {
    const fractional = validRows();
    fractional[0].recorded_at_ms = 1.5;
    expect(ConsentReceiptRowsSchema.safeParse(fractional).success).toBe(false);

    const zero = validRows();
    zero[0].recorded_at_ms = 0;
    expect(ConsentReceiptRowsSchema.safeParse(zero).success).toBe(false);

    const negative = validRows();
    negative[0].recorded_at_ms = -1;
    expect(ConsentReceiptRowsSchema.safeParse(negative).success).toBe(false);
  });

  it("reports a blank text version as a regex format failure with the message the refusal has always carried", () => {
    for (const blank of ["", "   ", "\t\n"]) {
      const row = validRows();
      row[0].consent_text_version = blank;
      const result = ConsentReceiptRowsSchema.safeParse(row);
      expect(result.success).toBe(false);
      const issue = result.error?.issues.find((i) => i.path.join(".") === "0.consent_text_version");
      expect(issue?.code).toBe("invalid_format");
      expect(issue?.message).toBe("Invalid input");
    }
  });

  it("refuses a blank text version and an empty purposes list, the evidence of what the buyer agreed to", () => {
    const blankText = validRows();
    blankText[0].consent_text_version = "   ";
    expect(ConsentReceiptRowsSchema.safeParse(blankText).success).toBe(false);

    const noPurpose = validRows();
    noPurpose[0].purposes = [];
    expect(ConsentReceiptRowsSchema.safeParse(noPurpose).success).toBe(false);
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

  it("throws ConsentReceiptValidationError, not a transient write error, for a deterministic validation failure", async () => {
    const { supabase, from } = fakeSupabase({ data: [], error: null });
    const bad = validRows();
    bad[0].consent_text_version = "   ";

    const err = await persistBuyerConsentReceipts(supabase, bad).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConsentReceiptValidationError);
    expect(err).toBeInstanceOf(ConsentReceiptWriteError);
    expect(from).not.toHaveBeenCalled();
  });

  it("throws ConsentReceiptWriteError when the database stores fewer rows than were sent", async () => {
    const rows = buildBuyerConsentReceipts({
      saleIntentId: "intent-2",
      productId: "product-1",
      provider: "paddle",
      recordedAtMs: 1_765_500_000_000,
      notice: { textVersion: "v1", purpose: "purchase notice" },
      marketing: { textVersion: "v1", purpose: "marketing", optedIn: true },
    });
    const { supabase } = fakeSupabase({
      data: [{ id: "r1", consent_kind: NOTICE_CONSENT_KIND }],
      error: null,
    });

    await expect(persistBuyerConsentReceipts(supabase, rows)).rejects.toThrow("stored 1 of 2 rows");
  });

  it("throws ConsentReceiptWriteError when the insert stores zero rows", async () => {
    const { supabase, insert } = fakeSupabase({ data: [], error: null });

    await expect(persistBuyerConsentReceipts(supabase, validRows().slice(0, 1))).rejects.toThrow("stored 0 of 1 rows");
    expect(insert).toHaveBeenCalledTimes(1);
  });

  it("wraps a throw from the insert call itself in ConsentReceiptWriteError, keeping the cause", async () => {
    const cause = new Error("connection reset (test)");
    const supabase = {
      from: () => ({
        insert: () => {
          throw cause;
        },
      }),
    } as never;

    const err = await persistBuyerConsentReceipts(supabase, validRows().slice(0, 1)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConsentReceiptWriteError);
    expect(err).not.toBeInstanceOf(ConsentReceiptValidationError);
    expect((err as Error).message).toBe("buyer consent receipt insert threw");
    expect((err as Error).cause).toBe(cause);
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
