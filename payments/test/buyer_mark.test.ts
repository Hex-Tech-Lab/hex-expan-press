// The per-buyer mark (ADR 0104, option A). The cases of the first version, scripts/__tests__/test_watermark_api.py of 29 Nov 2026, apply here.
import { beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { decodePDFRawStream, PDFArray, PDFDict, PDFDocument, PDFName, type PDFRawStream, PDFString } from "@cantoo/pdf-lib";
import { BuyerMarkError, markCode, markForBuyer, placementPages, readMarks, sha256Hex, type MarkedSale } from "../src/buyer_mark";

const KEY = new Uint8Array(32).fill(7);
const OTHER_KEY = new Uint8Array(32).fill(8);
const SALE: MarkedSale = { provider: "whop", saleId: "pay_1", productId: "00000000-0000-4000-8000-000000000001" };

async function book(pageCount: number, leaveOut?: string, empty = false): Promise<Uint8Array> {
  const doc = await PDFDocument.create({ updateMetadata: false });
  for (let i = 1; i <= pageCount; i++) doc.addPage([400, 600]).drawText(`Page ${i}`, { x: 50, y: 300 });
  const { context, catalog } = doc;
  const tags: Record<string, Parameters<typeof catalog.set>[1]> = {
    StructTreeRoot: context.register(context.obj({ Type: "StructTreeRoot", K: [context.obj({ S: "Document" })] })),
    MarkInfo: context.obj({ Marked: true }),
    Lang: PDFString.of("en"),
    Metadata: context.register(context.stream("<x/>", { Type: "Metadata", Subtype: "XML" })),
  };
  for (const [name, value] of Object.entries(tags)) if (name !== leaveOut) catalog.set(PDFName.of(name), value);
  const nothing: typeof tags = { StructTreeRoot: context.obj({ K: [{}] }), MarkInfo: context.obj({ Marked: false }), Lang: PDFString.of(" "), Metadata: context.register(context.flateStream("")) };
  if (leaveOut && empty) catalog.set(PDFName.of(leaveOut), nothing[leaveOut]);
  return doc.save();
}

let ten: Uint8Array;
beforeAll(async () => {
  ten = await book(10);
});
const mark = (pdf: Uint8Array, change: Partial<Parameters<typeof markForBuyer>[0]> = {}) =>
  markForBuyer({ pdf, approvedSha256: sha256Hex(pdf), sale: SALE, key: KEY, keyVersion: 1, placementCount: 3, ...change });

describe("the code of a sale", () => {
  it("is the same every time, and another one for any other sale or key", () => {
    const code = markCode(KEY, SALE);
    expect(code).toMatch(/^[0-9a-f]{64}$/);
    expect(markCode(KEY, { ...SALE })).toBe(code);
    const others = [
      markCode(OTHER_KEY, SALE),
      markCode(KEY, { ...SALE, provider: "paddle" }),
      markCode(KEY, { ...SALE, saleId: "pay_2" }),
      markCode(KEY, { ...SALE, productId: "2" }),
      markCode(KEY, { provider: "whop", saleId: 'pay_1","x', productId: "y" }),
      markCode(KEY, { provider: "whop", saleId: "pay_1", productId: 'x","y' }),
    ];
    expect(new Set([code, ...others]).size).toBe(others.length + 1);
  });

  it("refuses a short key and an empty part of the sale", () => {
    expect(() => markCode(new Uint8Array(31), SALE)).toThrow(/at least 32 bytes/);
    for (const part of ["provider", "saleId", "productId"]) expect(() => markCode(KEY, { ...SALE, [part]: " " })).toThrow(/must all be given/);
  });
});

describe("the pages that carry the code", () => {
  it.each([[3, 3], [4, 3], [10, 3], [10, 5], [10, 10], [99, 4]])("a book of %i pages, %i codes: distinct, sorted, with the last two pages", (pageCount, count) => {
    const pages = placementPages(KEY, SALE, pageCount, count);
    expect(pages).toHaveLength(count);
    expect(pages).toEqual([...new Set(pages)].sort((a, b) => a - b));
    expect(pages.slice(-2)).toEqual([pageCount - 1, pageCount]);
    expect(pages[0]).toBeGreaterThanOrEqual(1);
    expect(placementPages(KEY, SALE, pageCount, count)).toEqual(pages);
  });

  it("differ between sales, so two buyers cannot find the page by comparing the first", () => {
    const first = Array.from({ length: 30 }, (_, i) => placementPages(KEY, { ...SALE, saleId: `pay_${i}` }, 99, 3)[0]);
    expect(new Set(first).size).toBeGreaterThan(15);
  });

  it.each([[2, 3], [0, 3], [2.5, 3], [4, 5], [10, 2], [10, 3.5], [10, Number.NaN]])("refuses a book of %d pages with %d codes", (pageCount, count) => {
    expect(() => placementPages(KEY, SALE, pageCount, count)).toThrow(BuyerMarkError);
  });
});

describe("a buyer's copy", () => {
  it("carries the code on its pages and in the document information, and on no other page", async () => {
    const copy = await mark(ten);
    const found = await readMarks(copy.pdf);
    expect(copy.pages).toEqual(placementPages(KEY, SALE, 10, 3));
    expect(copy.sha256).toBe(sha256Hex(copy.pdf));
    expect(found.info).toBe(copy.code);
    expect([...found.pages]).toEqual(copy.pages.map((page) => [page, [copy.code]]));
    expect(found).toMatchObject({ pageCount: 10, tags: ["StructTreeRoot", "MarkInfo", "Lang", "Metadata"] });
  });

  it("is the same file every time, and another file for another sale", async () => {
    vi.useFakeTimers({ now: 0, toFake: ["Date"] });
    onTestFinished(() => void vi.useRealTimers());
    const copy = await mark(ten);
    vi.setSystemTime(5000);
    expect((await mark(ten)).sha256).toBe(copy.sha256);
    expect((await mark(ten, { sale: { ...SALE, saleId: "pay_2" } })).sha256).not.toBe(copy.sha256);
  });

  it("does not hold the sale id or the provider in clear", async () => {
    const text = Buffer.from((await mark(ten)).pdf).toString("latin1");
    expect(text).not.toContain(SALE.saleId);
    expect(text).not.toContain(SALE.provider);
  });

  it("names the version of the key, for the day the key is changed", async () => {
    expect((await readMarks((await mark(ten, { keyVersion: 3 })).pdf)).keyVersion).toBe("3");
  });

  it("of a book whose pages do not start at 0 writes its numbers without an exponent", async () => {
    const doc = await PDFDocument.load(ten, { updateMetadata: false });
    doc.getPages().forEach((page) => page.setMediaBox(-17.9999999, -11.9999999, 400, 600));
    const { pdf, code, pages } = await mark(await doc.save());
    const page = (await PDFDocument.load(pdf, { updateMetadata: false })).getPage(pages[0] - 1);
    const contents = page.node.Contents() as PDFArray;
    const text = contents.asArray().map((_, i) => Buffer.from(decodePDFRawStream(contents.lookup(i) as PDFRawStream).decode()).toString("latin1")).find((part) => part.includes(code));
    expect(text).toContain(" Tf 0.00 0.00 Td ");
  });

  it("of a book whose document information points nowhere gets a new one", async () => {
    const doc = await PDFDocument.load(ten, { updateMetadata: false });
    doc.context.trailerInfo.Info = doc.context.nextRef();
    const { pdf, code } = await mark(await doc.save());
    expect((await readMarks(pdf)).info).toBe(code);
  });

  it("a RangeError is passed on, because it can be a lack of memory", async () => {
    onTestFinished(() => void vi.restoreAllMocks());
    const full = new RangeError("Array buffer allocation failed");
    vi.spyOn(PDFDocument.prototype, "save").mockRejectedValueOnce(full);
    await expect(mark(ten)).rejects.toBe(full);
    vi.spyOn(PDFDocument, "load").mockRejectedValueOnce(full);
    await expect(mark(ten)).rejects.toBe(full);
  });

  it("of a book that prints a SHA-256 itself carries only its own code", async () => {
    const doc = await PDFDocument.load(ten, { updateMetadata: false });
    const printed = "c".repeat(64);
    for (const page of doc.getPages()) page.node.addContentStream(doc.context.register(doc.context.flateStream(`BT /F1 9 Tf 50 50 Td (${printed}) Tj ET`)));
    const copy = await mark(await doc.save());
    expect([...(await readMarks(copy.pdf)).pages]).toEqual(copy.pages.map((page) => [page, [copy.code]]));
  });

  it("can be read again when more codes are asked for later", async () => {
    const old = await mark(ten);
    expect((await mark(ten, { placementCount: 5 })).pages).not.toEqual(old.pages);
    expect([...(await readMarks(old.pdf)).pages.keys()]).toEqual(old.pages);
  });
});

describe("bookmarks, links and named places", () => {
  it("are the same in the copy, and still point at the same pages", async () => {
    const doc = await PDFDocument.load(ten, { updateMetadata: false });
    const { context, catalog } = doc;
    const place = (page: number) => [doc.getPage(page - 1).ref, "XYZ", 0, 600, null];
    const outlines = context.nextRef();
    const entry = context.register(context.obj({ Parent: outlines, Dest: place(5) }));
    context.assign(outlines, context.obj({ Type: "Outlines", First: entry, Last: entry, Count: 1 }));
    catalog.set(PDFName.of("Outlines"), outlines);
    catalog.set(PDFName.of("Dests"), context.obj({ Chapter: place(9) }));
    // The last page always carries a code, so its link is the one most at risk.
    doc.getPage(9).node.set(PDFName.of("Annots"), context.obj([{ Type: "Annot", Subtype: "Link", Rect: [0, 0, 9, 9], Dest: "Chapter" }]));

    const seen = async (pdf: Uint8Array) => {
      const read = await PDFDocument.load(pdf, { updateMetadata: false });
      const at = (dest: PDFArray) => [read.getPages().findIndex((page) => page.ref === dest.get(0)) + 1, dest.toString()];
      const outline = read.catalog.lookup(PDFName.of("Outlines"), PDFDict).lookup(PDFName.of("First"), PDFDict);
      return {
        bookmark: at(outline.lookup(PDFName.of("Dest"), PDFArray)),
        named: at(read.catalog.lookup(PDFName.of("Dests"), PDFDict).lookup(PDFName.of("Chapter"), PDFArray)),
        link: read.getPage(9).node.Annots()?.toString(),
      };
    };
    const linked = await doc.save();
    const before = await seen(linked);
    expect([before.bookmark[0], before.named[0]]).toEqual([5, 9]);
    expect(before.link).toContain("Chapter");
    expect(await seen((await mark(linked)).pdf)).toEqual(before);
  });
});

describe("what is refused", () => {
  it("a book with a digital signature, with or without the flag of the form, also written inside the field", async () => {
    for (const [flag, inside] of [[true, false], [false, false], [true, true], [false, true]]) {
      const doc = await PDFDocument.load(ten, { updateMetadata: false });
      const { context, catalog } = doc;
      const written = context.obj({ Type: "Sig", Filter: "Adobe.PPKLite", ByteRange: [0, 1, 2, 3] });
      const signature = inside ? written : context.register(written);
      const field = context.register(context.obj({ FT: "Sig", V: signature }));
      catalog.set(PDFName.of("AcroForm"), context.obj(flag ? { Fields: [field], SigFlags: 3 } : { Fields: [field] }));
      await expect(mark(await doc.save())).rejects.toThrow(/digital signature/);
    }
  });

  it.each<[string, (doc: PDFDocument) => void]>([
    ["a page without a size", (doc) => doc.getPages().forEach((page) => page.node.delete(PDFName.of("MediaBox")))],
    ["a page whose content does not unpack", (doc) => doc.getPage(0).node.set(PDFName.of("Contents"), doc.context.register(doc.context.stream("x", { Filter: "Fl" })))],
    ["document information that is a list", (doc) => void (doc.context.trailerInfo.Info = doc.context.register(doc.context.obj([1])))],
  ])("a book with %s, as a fault of the book and not of the library", async (_case, damage) => {
    const doc = await PDFDocument.load(ten, { updateMetadata: false });
    damage(doc);
    await expect(mark(await doc.save())).rejects.toThrow(BuyerMarkError);
  });

  it("a book that is encrypted", async () => {
    const doc = await PDFDocument.load(ten, { updateMetadata: false });
    doc.encrypt({ ownerPassword: "owner", userPassword: "" });
    await expect(mark(await doc.save())).rejects.toThrow(BuyerMarkError);
  });

  it("a file that is not the approved one", async () => {
    await expect(mark(ten, { approvedSha256: "0".repeat(64) })).rejects.toThrow(/not the approved one/);
  });

  it("a copy that is already marked", async () => {
    await expect(mark((await mark(ten)).pdf)).rejects.toThrow(/already carries a code/);
  });

  it.each(["StructTreeRoot", "MarkInfo", "Lang", "Metadata"])("a book without %s, and one where it is there but says nothing", async (name) => {
    for (const empty of [false, true]) await expect(mark(await book(4, name, empty))).rejects.toThrow(`the book lacks a usable ${name}`);
  });

  it.each<[string, (doc: PDFDocument) => void]>([
    ["StructTreeRoot", (doc) => doc.catalog.set(PDFName.of("StructTreeRoot"), doc.context.obj({ K: [{ S: PDFString.of("Document") }] }))],
    ["Metadata", (doc) => doc.catalog.set(PDFName.of("Metadata"), doc.context.register(doc.context.stream("\0 \0")))],
  ])("a book whose %s only looks filled", async (name, spoil) => {
    const doc = await PDFDocument.load(ten, { updateMetadata: false });
    spoil(doc);
    await expect(mark(await doc.save())).rejects.toThrow(`the book lacks a usable ${name}`);
  });

  it("a file with a stream that does not unpack, also when it is only read", async () => {
    const doc = await PDFDocument.load(ten, { updateMetadata: false });
    doc.catalog.set(PDFName.of("Metadata"), doc.context.register(doc.context.stream("x", { Filter: "NoSuchFilter" })));
    const pdf = await doc.save();
    for (const use of [mark, readMarks]) await expect(use(pdf)).rejects.toThrow(BuyerMarkError);
  });

  it.each([0, 1.5, Number.NaN])("key version %d", async (keyVersion) => {
    await expect(mark(ten, { keyVersion })).rejects.toThrow(/key version/);
  });

  it("a file that is no PDF, and one that is cut off", async () => {
    await expect(mark(new TextEncoder().encode("no pdf"))).rejects.toThrow(BuyerMarkError);
    await expect(mark(ten.slice(0, 400))).rejects.toThrow(BuyerMarkError);
  });

  it("a book that is too short", async () => {
    await expect(mark(await book(2))).rejects.toThrow(/cannot carry/);
  });
});
