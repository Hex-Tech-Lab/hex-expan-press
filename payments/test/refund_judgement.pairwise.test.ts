import { readFileSync } from "node:fs";
import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import { isFullRefund } from "../src/link_revocation.ts";
import { readRefundParts } from "../src/refund_mark.ts";

/** Rows from docs/testing/pairwise/refund_judgement.model.txt (PICT, three-way). */
type Row = Record<"buyer_currency" | "original" | "dollars" | "euros" | "second_notice", string>;
const [head, ...lines] = readFileSync(new URL("../../docs/testing/pairwise/refund_judgement.rows.tsv", import.meta.url), "utf8").trim().split(/\r?\n/).map((line) => line.split("\t"));
const rows = lines.map((cells) => Object.fromEntries(head.map((name, i) => [name, cells[i]])) as Row);

const SALE = {
  usd: { presentment_currency: "USD", presentment_total: "10.26" },
  eur: { presentment_currency: "EUR", presentment_total: "9.50" },
  eur_no_total: { presentment_currency: "EUR", presentment_total: null },
  not_recorded: { presentment_currency: null, presentment_total: null },
} as Record<string, { presentment_currency: string | null; presentment_total: string | null }>;

function notice(row: Row, extra: number) {
  const dollars = (row.dollars === "equal" ? 10.26 : 10.2) + extra;
  const original = row.original === "eur" ? { amount: (row.euros === "equal" ? 9.5 : 9.4) + extra, currency: "eur" } : { amount: dollars, currency: "usd" };
  return { amount: dollars, currency: "usd", ...(row.original === "none" ? {} : { original }) };
}

/** Full when one currency covers its own total. Partial only when nothing is open: ADR 0103 rules 1 and 4. */
function expected(row: Row): boolean | null {
  const euroSale = row.buyer_currency.startsWith("eur");
  const judgedInEuros = row.buyer_currency === "eur" && row.original === "eur";
  if ((judgedInEuros ? row.euros : row.dollars) === "equal") return true;
  if (row.second_notice === "larger") return null;
  return judgedInEuros || !(euroSale || row.original === "eur") ? false : null;
}

async function recorded(notices: unknown[]) {
  const data = notices.map((refunded) => ({ details: { refund_id: "rf_1", refunded } }));
  const query = { select: () => query, eq: () => query, abortSignal: async () => ({ data, error: null }) };
  return await readRefundParts({ from: () => query } as unknown as SupabaseClient, "whop", "pay_1", new AbortController().signal);
}

describe("full, partial or open, for every three-way combination", () => {
  it("covers all three answers", () => {
    expect(new Set(rows.map(expected))).toEqual(new Set([true, false, null]));
  });

  it.each(rows)("$buyer_currency sale, original $original, dollars $dollars, euros $euros, second notice $second_notice", async (row) => {
    const second = row.second_notice === "none" ? [] : [notice(row, row.second_notice === "larger" ? 0.01 : 0)];
    for (const notices of [[notice(row, 0), ...second], [...second, notice(row, 0)]]) {
      expect(isFullRefund(await recorded(notices), { total_usd: "10.26", ...SALE[row.buyer_currency] })).toBe(expected(row));
    }
  });
});
