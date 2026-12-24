import { readFileSync } from "node:fs";
import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import { isFullRefund } from "../src/link_revocation.ts";
import { readRefundParts } from "../src/refund_mark.ts";

/** Rows from docs/testing/pairwise/refund_judgement.model.txt (PICT, three-way). */
type Row = Record<"buyer_currency" | "original" | "dollars" | "euros" | "second_notice" | "second_settled", string>;
const [head, ...lines] = readFileSync(new URL("../../docs/testing/pairwise/refund_judgement.rows.tsv", import.meta.url), "utf8").trim().split(/\r?\n/).map((line) => line.split("\t"));
const rows = lines.map((cells) => Object.fromEntries(head.map((name, i) => [name, cells[i]])) as Row);

const SALE = {
  usd: { presentment_currency: "USD", presentment_total: "10.26" },
  eur: { presentment_currency: "EUR", presentment_total: "9.50" },
  eur_no_total: { presentment_currency: "EUR", presentment_total: null },
  not_recorded: { presentment_currency: null, presentment_total: null },
} as Record<string, { presentment_currency: string | null; presentment_total: string | null }>;

function notice(row: Row, second: boolean) {
  const extra = second && row.second_notice === "larger" ? 0.01 : 0;
  const dollars = (row.dollars === "equal" ? 10.26 : 10.2) + extra;
  // Only the second notice settles other money than the first. An original, when named, stays as it was.
  const settled = { amount: dollars - (second && row.second_settled === "less" ? 0.06 : 0), currency: second && row.second_settled === "pounds" ? "gbp" : "usd" };
  const original = row.original === "eur" ? { amount: (row.euros === "equal" ? 9.5 : 9.4) + extra, currency: "eur" } : { amount: dollars, currency: "usd" };
  return { ...settled, ...(row.original === "none" ? {} : { original }) };
}

/** Full when one currency covers its own total. Partial only when nothing is open: ADR 0103 rules 1 and 4. */
function expected(row: Row): boolean | null {
  // With no original, the settled money is the named money. Dollars against pounds have no smaller one, so nothing is proved.
  if (row.original === "none" && row.second_settled === "pounds") return null;
  // With no original, the settled money is also the named money, so fewer dollars is a dispute and the smaller notice counts.
  const lessNamed = row.original === "none" && row.second_settled === "less";
  const disputed = row.second_notice === "larger" || row.second_settled === "pounds" || lessNamed;
  const secondCounts = lessNamed || (row.original !== "usd" && row.second_notice === "same" && row.second_settled !== "same");
  const dollarsCover = row.dollars === "equal" && !secondCounts;
  if (row.buyer_currency === "eur" && row.original === "eur") return row.euros === "equal" || (disputed ? null : false);
  // Euros named on a sale with no euro total: only the settled dollars can be compared, and they never prove a partial refund.
  if (row.original === "eur") return dollarsCover || null;
  return dollarsCover || (disputed || row.buyer_currency.startsWith("eur") ? null : false);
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

  it.each(rows)("$buyer_currency sale, original $original, dollars $dollars, euros $euros, second notice $second_notice, settled $second_settled", async (row) => {
    const second = row.second_notice === "none" ? [] : [notice(row, true)];
    for (const notices of [[notice(row, false), ...second], [...second, notice(row, false)]]) {
      expect(isFullRefund(await recorded(notices), { total_usd: "10.26", ...SALE[row.buyer_currency] })).toBe(expected(row));
    }
  });
});

describe("a notice that names only settled money, beside one that names what the processor moved", () => {
  const moved = { amount: 10.26, currency: "usd", original: { amount: 9.5, currency: "eur" } };
  const pounds = { amount: 8.1, currency: "gbp" };
  const judge = async (notices: unknown[]) => isFullRefund(await recorded(notices), { total_usd: "10.26", ...SALE.eur });
  const everyOrder = (notices: unknown[]): unknown[][] =>
    notices.length < 2 ? [notices] : notices.flatMap((first, i) => everyOrder(notices.filter((_, k) => k !== i)).map((rest) => [first, ...rest]));

  it.each([
    ["the settled currency agrees", [moved, { amount: 10.26, currency: "usd" }], true],
    ["the moved currency agrees", [moved, { amount: 9.5, currency: "eur" }], true],
    ["a third currency proves nothing", [moved, pounds], null],
    ["a third currency proves nothing beside an agreeing notice", [moved, { amount: 10.26, currency: "usd" }, pounds], null],
    ["the settled currency agrees with either of two clear notices", [moved, { amount: 9.5, currency: "eur", original: { amount: 9.5, currency: "eur" } }, { amount: 10.26, currency: "usd" }], true],
    ["a notice with no amount changes nothing", [moved, null], true],
  ])("%s, in every row order", async (_name, notices, answer) => {
    for (const order of everyOrder(notices)) expect(await judge(order)).toBe(answer);
  });
});
