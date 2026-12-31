import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ admin: vi.fn() }));
vi.mock("../../../payments/src/supabase_admin.ts", () => ({ getSupabaseAdmin: m.admin }));
import { parseRecordArgs, recordAgreement, runCli } from "../record_agreement.ts";

const ID = "9a3b37eb-3aca-4bb9-b320-bafa3efdfbbc";
const REF = "abcdefghij";
const PDF = "%PDF-1.7 agreement";
const SHA = createHash("sha256").update(PDF).digest("hex");
const file = join(mkdtempSync(join(tmpdir(), "agreement-")), "a.pdf");
writeFileSync(file, PDF);
const ARGS = { productId: ID, file, share: 50, title: "Creator Publishing Agreement", replace: false, apply: true, database: REF };

type Rows = Array<Record<string, unknown>> | null;
let tables: Record<string, Rows>;
let stored: Map<string, Uint8Array>;
let upserts: unknown[];
let refuseRow: boolean;
let unread: string;
let sentMeanwhile: Rows;

function client() {
  const from = (table: string) => {
    const chain: Record<string, unknown> = {};
    for (const step of ["select", "eq", "lte", "order", "limit"]) chain[step] = () => chain;
    chain.gt = () => ((table = "later_terms"), chain); // only the later shares are read this way
    chain.then = (done: (answer: unknown) => unknown) => done(tables[table] === null ? { data: null, error: { message: "down" } } : { data: tables[table], error: null, count: unread === `${table} without a count` ? null : (tables[table]?.length ?? 0) + (table === unread ? 1 : 0) });
    chain.upsert = async (row: unknown, how: unknown) => (upserts.push([table, row, how]), (tables.esign_envelopes = sentMeanwhile ?? tables.esign_envelopes), { error: refuseRow ? { message: "refused" } : null });
    return chain;
  };
  const bucket = {
    upload: async (path: string, bytes: Uint8Array) => (stored.has(path) ? { error: { message: "exists" } } : (stored.set(path, bytes), { error: null })),
    download: async (path: string) => {
      const bytes = stored.get(path);
      return bytes ? { data: new Blob([new Uint8Array(bytes)]), error: null } : { data: null, error: { message: "not found" } };
    },
  };
  return { from, storage: { from: () => bucket } };
}

beforeEach(() => {
  tables = { products: [{ creator_id: "c1", title: "Book" }], creator_terms: [{ creator_split_pct: 50 }], later_terms: [{ creator_split_pct: "50.00" }], consents: [], esign_envelopes: [] };
  stored = new Map();
  upserts = [];
  refuseRow = false;
  unread = "";
  sentMeanwhile = null;
  m.admin.mockResolvedValue(client());
  vi.stubEnv("SUPABASE_URL", `https://${REF}.supabase.co`);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const envelope = (over: object = {}) => ({ provider: "firma", envelope_id: "env_1", document_sha256: "f".repeat(64), creator_split_pct: 50, ...over });
const signed = (over: object = {}) => ({ external_ref: "env_1", auth_provider: "firma", decision: "given", ...over });

describe("record_agreement", () => {
  it("stores the PDF under its SHA-256 and writes the row", async () => {
    await expect(recordAgreement(ARGS)).resolves.toMatch(/^recorded on abcdefghij: .* gets 50%, as in creator_terms/);
    expect([...stored.keys()]).toEqual([`agreements/${SHA}.pdf`]);
    expect(upserts).toEqual([["product_agreements", {
      product_id: ID, document_path: `legal-docs/agreements/${SHA}.pdf`, document_sha256: SHA, document_title: ARGS.title, creator_split_pct: 50, updated_at: expect.any(String),
    }, { onConflict: "product_id" }]]);
  });

  it("changes nothing in a dry run", async () => {
    await expect(recordAgreement({ ...ARGS, apply: false, database: undefined })).resolves.toContain("Dry run: nothing was changed");
    expect([stored.size, upserts.length]).toEqual([0, 0]);
  });

  it("can be repeated: the file is there already", async () => {
    await recordAgreement(ARGS);
    await expect(recordAgreement(ARGS)).resolves.toContain("recorded on");
  });

  it.each([
    ["no share", [], "has no share for this book yet"],
    ["another share", [{ creator_split_pct: "40.00" }], "creator_terms says 40%: with that difference no sale is possible"],
  ])("says so when creator_terms has %s", async (_case, terms, text) => {
    tables.creator_terms = terms;
    await expect(recordAgreement(ARGS)).resolves.toContain(text);
  });

  it("says so when creator_terms has another share with a later date", async () => {
    tables.later_terms = [{ creator_split_pct: 50 }, { creator_split_pct: "40.00" }];
    for (const current of [[{ creator_split_pct: 50 }], []]) {
      tables.creator_terms = current;
      await expect(recordAgreement(ARGS)).resolves.toContain("creator_terms has another share with a later date: with that difference no sale is possible");
    }
  });

  it.each([
    ["signed", envelope(), [signed()], "already signed"],
    ["sent", envelope(), [], "was sent (env_1)"],
    ["sent with the same PDF and another share", envelope({ document_sha256: SHA, creator_split_pct: "40.00" }), [], "was sent"],
    ["signed without a recorded envelope", envelope({ document_sha256: SHA, envelope_id: "null" }), [signed({ external_ref: null })], "already signed"],
    ["signed at another provider", envelope({ document_sha256: SHA }), [signed({ auth_provider: "other" })], "already signed"],
    ["made before SHA-256 were kept", envelope({ document_sha256: null }), [], "was sent"],
  ])("refuses when another contract is %s, unless told to replace it", async (_case, row, consents, text) => {
    tables.esign_envelopes = [row];
    tables.consents = consents;
    await expect(recordAgreement(ARGS)).rejects.toThrow(text);
    expect([stored.size, upserts.length]).toEqual([0, 0]);
    await expect(recordAgreement({ ...ARGS, replace: true })).resolves.toContain("recorded on");
  });

  it.each([["sent", []], ["signed", [signed()]]])("goes on when this very contract was %s", async (_case, consents) => {
    tables.esign_envelopes = [envelope({ document_sha256: SHA, creator_split_pct: "50.00" })];
    tables.consents = consents;
    await expect(recordAgreement(ARGS)).resolves.toContain("recorded on");
  });

  it("says so when another contract was sent while this one was recorded", async () => {
    sentMeanwhile = [envelope()];
    await expect(recordAgreement(ARGS)).rejects.toThrow("the agreement is recorded, but another contract for this book was sent (env_1)");
    expect(upserts).toHaveLength(1);
  });

  it.each([
    ["the database is another one", () => vi.stubEnv("SUPABASE_URL", "https://other.supabase.co"), "is not the configured database other"],
    ["the address is no Supabase project", () => vi.stubEnv("SUPABASE_URL", "https://example.com"), "is not a Supabase project address"],
    ["the key is missing", () => m.admin.mockResolvedValue(null), "SUPABASE_SECRET_KEY is not set"],
    ["the product is unknown", () => (tables.products = []), "product not found"],
    ["a read fails", () => (tables.consents = null), "the consents could not be read: down"],
    ["the list of consents is cut off", () => (unread = "consents"), "the consents could not be read in full: 0 of 1 rows"],
    ["the list of envelopes comes without a count", () => (unread = "esign_envelopes without a count"), "could not be read in full: 0 of an unknown number of rows"],
    ["the list of envelopes is cut off", () => (unread = "esign_envelopes"), "the envelopes could not be read in full: 0 of 1 rows"],
    ["the list of later shares is cut off", () => (unread = "later_terms"), "the later shares in creator_terms could not be read in full: 1 of 2 rows"],
    ["the storage holds another file there", () => stored.set(`agreements/${SHA}.pdf`, new Uint8Array([1])), "is not the one given here"],
    ["the row is refused", () => (refuseRow = true), "the database refused the row"],
  ])("refuses when %s", async (_case, arrange, text) => {
    arrange();
    await expect(recordAgreement(ARGS)).rejects.toThrow(text);
  });

  it("refuses a file that is not a PDF", async () => {
    const other = join(tmpdir(), "not-a-pdf.txt");
    writeFileSync(other, "text");
    await expect(recordAgreement({ ...ARGS, file: other })).rejects.toThrow("the file is not a PDF");
  });
});

describe("arguments", () => {
  const good = [ID, "a.pdf", "--share", "50", "--title", "T"];
  it.each([
    [good, { productId: ID, file: "a.pdf", share: 50, title: "T", replace: false, apply: false }],
    [[...good, "--apply", "--database", REF], { productId: ID, file: "a.pdf", share: 50, title: "T", replace: false, apply: true, database: REF }],
  ])("reads %j", (argv, args) => expect(parseRecordArgs(argv)).toEqual(args));

  it.each([
    [[]], [["x", ...good.slice(1)]], [good.slice(0, 4)], [[...good, "more"]], [[...good, "--apply"]], [[...good, "--database", REF]], [[...good, "--unknown"]],
    ...["0", "101", "-5", "5e1", "50%", "33.333", ""].map((share) => [[ID, "a.pdf", `--share=${share}`, "--title", "T"]]),
  ])("refuses %j", (argv) => expect(parseRecordArgs(argv)).toBeNull());

  it("answers with an exit code", async () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await runCli([])).toBe(2);
    expect(await runCli([ID, file, "--share", "50", "--title", "T"])).toBe(0);
    tables.products = [];
    expect(await runCli([ID, file, "--share", "50", "--title", "T"])).toBe(1);
    expect(said).toHaveBeenLastCalledWith("stopped: product not found");
  });
});
