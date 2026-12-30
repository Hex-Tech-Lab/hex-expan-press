// A combination table (PICT) holds every pair of values, but not every case: the normal, successful case can be missing. On PR #306 it was,
// and nine of our seventeen tables about money, signing and delivery had the same gap. So each model names its main case in a line
//   # main: factor=value, factor=value
// and a row must match it. If none does, name it in <model>.seed.tsv and make the rows again with /e:<seed>.
import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";

const DIR = new URL("../../docs/testing/pairwise/", import.meta.url);
const models = readdirSync(DIR).filter((f) => f.endsWith(".model.txt")).map((f) => f.replace(".model.txt", ""));

/** Models from before this rule that do not name their main case yet. The list may only get shorter. */
const WITHOUT_MAIN_CASE = [
  "book_assets_resolver", "book_previewer_read_aloud", "book_previewer_toolbar", "buyer_copy_cleanup", "checkout_page_rails",
  "checkout_rails_resolver", "consent_parser", "consistency_surfaces", "landing_browse_books", "launch_gate", "launch_release_path",
  "pay_root", "preview_scroll_cue", "read_aloud_page_turn", "refund_audit_context", "release_download", "storefront_listing_and_legal",
];

const read = (name: string): string => readFileSync(new URL(name, DIR), "utf8");
const mainCasesOf = (model: string): string[] => [...read(`${model}.model.txt`).matchAll(/^# main:(.*)$/gm)].map((m) => m[1].trim());

describe("every combination table holds its main case", () => {
  it.each(models.filter((m) => !WITHOUT_MAIN_CASE.includes(m)))("%s", (model) => {
    const found = mainCasesOf(model);
    expect(found, `${model}.model.txt needs exactly one "# main:" line`).toHaveLength(1);
    const main = found[0];
    const want = main.split(",").map((pair) => pair.split("=").map((part) => part.trim()));
    for (const pair of want) expect(pair, `${model}: "${pair.join("=")}" is not factor=value`).toHaveLength(2);
    const [names, ...rows] = read(`${model}.rows.tsv`).trim().split(/\r?\n/).map((line) => line.split("\t"));
    for (const [factor] of want) expect(names, `${model}: unknown factor`).toContain(factor);
    const hits = rows.filter((row) => want.every(([factor, value]) => row[names.indexOf(factor)] === value));
    expect(hits.length, `${model}: no row is the main case (${main})`).toBeGreaterThan(0);
  });

  it("the list of older models only names models that exist and still lack the line", () => {
    expect(WITHOUT_MAIN_CASE.filter((m) => !models.includes(m) || mainCasesOf(m).length > 0)).toEqual([]);
  });
});
