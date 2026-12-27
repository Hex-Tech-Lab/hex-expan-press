/**
 * The per-buyer mark in a PDF (ADR 0104, option A). Bytes in, bytes out: no network, no files, no settings and no clock.
 *
 *   code       HMAC-SHA256 over the sale, as 64 hex characters. It holds no name and no email address.
 *   placement  the last page, the page before it, and further pages chosen by the key. A buyer who drops the last pages keeps a code.
 *   where      invisible text in the bottom margin of each placement page, and one entry in the document information.
 *
 * The book is edited in place. Copying its pages into a new document would drop the tags that screen readers need. Every marked copy is
 * opened again before it is returned: a copy that lost a tag, a page or a code is never given out.
 * The same input always gives the same bytes, so a repeated job writes the same copy.
 */
import { createHash, createHmac } from "node:crypto";
import { decodePDFRawStream, PDFArray, PDFBool, PDFDict, PDFDocument, PDFHexString, PDFName, type PDFPage, PDFRawStream, PDFString } from "@cantoo/pdf-lib";
import { MIN_PLACEMENTS } from "./mark_limits.ts";

const MIN_KEY_BYTES = 32;
const CODE_RE = /^[0-9a-f]{64}$/;
const FONT_NAME = "ExpanPressCode";
/** Only text in the mark's own font: a book may print a SHA-256 of its own. */
const SHOWN_CODE_RE = new RegExp(`/${FONT_NAME}\\S* \\S+ Tf \\S+ \\S+ Td \\(([0-9a-f]{64})\\) Tj`, "g");
const INFO_CODE = PDFName.of("ExpanPressCode");
const INFO_KEY_VERSION = PDFName.of("ExpanPressKeyVersion");
const BYTE_RANGE = PDFName.of("ByteRange");
const textOf = (stream: PDFRawStream): string => Buffer.from(decodePDFRawStream(stream).decode()).toString("latin1");
/** An element of the tag tree names its type in S. */
const isElement = (value: unknown): boolean => value instanceof PDFDict && value.lookup(PDFName.of("S")) instanceof PDFName;
const holdsElement = (kids: unknown): boolean => (kids instanceof PDFArray ? kids.asArray().some((_, i) => isElement(kids.lookup(i))) : isElement(kids));
/**
 * The four entries of a tagged book that the edit must not lose. That they are there does not prove that the pages are tagged, or that the
 * book is accessible: a PDF/UA-1 validator decides that, before the book is approved.
 */
const TAG_ENTRIES: ReadonlyArray<[name: string, holds: (value: unknown) => boolean]> = [
  ["StructTreeRoot", (value) => value instanceof PDFDict && holdsElement(value.lookup(PDFName.of("K")))],
  ["MarkInfo", (value) => value instanceof PDFDict && value.lookup(PDFName.of("Marked")) === PDFBool.True],
  ["Lang", (value) => (value instanceof PDFString || value instanceof PDFHexString) && value.decodeText().trim() !== ""],
  ["Metadata", (value) => value instanceof PDFRawStream && /[^\s\0]/.test(textOf(value))],
];
const MARGIN_X_PT = 18;
const MARGIN_Y_PT = 12;
const FONT_PT = 6;

/** "bad_settings" is a fault of the site and ends when it is repaired. Every other reason is about the book: a second try fails the same way. */
export type BuyerMarkReason = "bad_settings" | "wrong_sha" | "unreadable" | "signed" | "not_tagged" | "too_short" | "already_marked" | "incomplete";

export class BuyerMarkError extends Error {
  override name = "BuyerMarkError";
  constructor(
    readonly reason: BuyerMarkReason,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export interface MarkedSale {
  /** Sale ids are unique per provider only. */
  provider: string;
  saleId: string;
  /** The product row id. */
  productId: string;
}

export interface BuyerCopy {
  pdf: Uint8Array;
  code: string;
  /** 1-based and sorted. Stored with the sale, so that a later change of placementCount leaves old copies readable. */
  pages: number[];
  sha256: string;
}

/** Reads BUYER_MARK_KEY: 32 bytes as base64. The error never shows the value. */
export function loadBuyerMarkKey(env: Record<string, string | undefined> = process.env): Uint8Array {
  const text = (env.BUYER_MARK_KEY ?? "").trim();
  const key = Buffer.from(text, "base64");
  // Buffer skips a wrong character, and would make another key out of a typing error.
  if (key.length !== 32 || key.toString("base64") !== text) throw new Error("BUYER_MARK_KEY is missing or is not 32 bytes as base64");
  return new Uint8Array(key);
}

export const sha256Hex = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

function hmac(key: Uint8Array, purpose: string, sale: MarkedSale, extra: number[] = []): string {
  if (key.byteLength < MIN_KEY_BYTES) throw new BuyerMarkError("bad_settings", `the mark key must have at least ${MIN_KEY_BYTES} bytes`);
  const parts = [sale.provider, sale.saleId, sale.productId];
  if (parts.some((part) => part.trim() === "")) throw new BuyerMarkError("bad_settings", "provider, sale id and product id must all be given");
  // A JSON list, so that no two sales can be written the same way.
  return createHmac("sha256", key).update(JSON.stringify([purpose, ...parts, ...extra])).digest("hex");
}

export const markCode = (key: Uint8Array, sale: MarkedSale): string => hmac(key, "code", sale);

/** The pages that carry the code: 1-based, sorted, distinct. A book too short for all of them is refused. */
export function placementPages(key: Uint8Array, sale: MarkedSale, pageCount: number, placementCount: number): number[] {
  if (!Number.isInteger(placementCount) || placementCount < MIN_PLACEMENTS) {
    throw new BuyerMarkError("bad_settings", `at least ${MIN_PLACEMENTS} pages must carry the code, not ${placementCount}`);
  }
  if (!Number.isInteger(pageCount) || pageCount < placementCount) throw new BuyerMarkError("too_short", `a book of ${pageCount} pages cannot carry ${placementCount} codes`);
  const others = Array.from({ length: pageCount - 2 }, (_, i) => i + 1)
    .map((page) => ({ page, rank: hmac(key, "page", sale, [page]) }))
    .sort((a, b) => (a.rank < b.rank ? -1 : 1))
    .slice(0, placementCount - 2)
    .map(({ page }) => page);
  return [...others, pageCount - 1, pageCount].sort((a, b) => a - b);
}

async function open(pdf: Uint8Array): Promise<PDFDocument> {
  try {
    // updateMetadata would write the time of the edit into the file and make every run different.
    return await PDFDocument.load(pdf, { updateMetadata: false, throwOnInvalidObject: true });
  } catch (cause) {
    if (cause instanceof RangeError) throw cause;
    throw new BuyerMarkError("unreadable", "the file cannot be read as a PDF", { cause });
  }
}

function infoOf(doc: PDFDocument): PDFDict | undefined {
  const info = doc.context.trailerInfo.Info;
  return info === undefined ? undefined : doc.context.lookupMaybe(info, PDFDict);
}

/** Any edit breaks a digital signature. Each one has a ByteRange, in an object of its own or written inside another one. */
function holdsSignature(object: unknown): boolean {
  if (object instanceof PDFArray) return object.asArray().some(holdsSignature);
  return object instanceof PDFDict && (object.has(BYTE_RANGE) || object.values().some(holdsSignature));
}
const isSigned = (doc: PDFDocument): boolean => doc.context.enumerateIndirectObjects().some(([, object]) => holdsSignature(object));

const tagsOf = (doc: PDFDocument): string[] => TAG_ENTRIES.filter(([name, holds]) => holds(doc.catalog.lookup(PDFName.of(name)))).map(([name]) => name);

function codesOnPage(page: PDFPage): string[] {
  const contents = page.node.Contents();
  const streams = contents instanceof PDFArray ? contents.asArray().map((ref) => page.doc.context.lookup(ref)) : [contents];
  return streams.flatMap((stream) => {
    if (!(stream instanceof PDFRawStream)) return [];
    return [...textOf(stream).matchAll(SHOWN_CODE_RE)].map((match) => match[1]);
  });
}

/** The library has errors of its own for a damaged part, such as a page without a size or a stream that does not unpack. */
async function readable<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (err) {
    // A RangeError can be a lack of memory, which says nothing about the book, or a damaged number in it. The caller has to allow for both.
    if (err instanceof BuyerMarkError || err instanceof RangeError) throw err;
    throw new BuyerMarkError("unreadable", "the file has a part that cannot be read", { cause: err });
  }
}

interface Marks {
  info: string | null;
  keyVersion: string | null;
  pages: Map<number, string[]>;
  tags: string[];
  pageCount: number;
}

/** The codes found in a file: the one in the document information, and those on each page. */
export const readMarks = (pdf: Uint8Array): Promise<Marks> => readable(marksIn(pdf));

async function marksIn(pdf: Uint8Array): Promise<Marks> {
  const doc = await open(pdf);
  const infoText = (name: PDFName): string | null => {
    const entry = infoOf(doc)?.lookup(name);
    return entry instanceof PDFHexString || entry instanceof PDFString ? entry.decodeText() : null;
  };
  const pages = new Map<number, string[]>();
  doc.getPages().forEach((page, i) => {
    const codes = codesOnPage(page);
    if (codes.length > 0) pages.set(i + 1, codes);
  });
  return { info: infoText(INFO_CODE), keyVersion: infoText(INFO_KEY_VERSION), pages, tags: tagsOf(doc), pageCount: doc.getPageCount() };
}

export interface MarkInput {
  pdf: Uint8Array;
  approvedSha256: string;
  sale: MarkedSale;
  key: Uint8Array;
  keyVersion: number;
  placementCount: number;
}

/** Makes the copy for one sale. `approvedSha256` is the hash the book was approved with: other bytes are refused, never marked. */
export const markForBuyer = (input: MarkInput): Promise<BuyerCopy> => readable(mark(input));

async function mark(input: MarkInput): Promise<BuyerCopy> {
  const { pdf, approvedSha256, sale, key, keyVersion, placementCount } = input;
  if (sha256Hex(pdf) !== approvedSha256) throw new BuyerMarkError("wrong_sha", "the file is not the approved one: its SHA-256 differs");
  if (!Number.isInteger(keyVersion) || keyVersion < 1) throw new BuyerMarkError("bad_settings", `the key version must be a whole number from 1, not ${keyVersion}`);
  const doc = await open(pdf);
  if (isSigned(doc)) throw new BuyerMarkError("signed", "the file has a digital signature, which any edit breaks");
  const tags = tagsOf(doc);
  const lacking = TAG_ENTRIES.map(([name]) => name).filter((name) => !tags.includes(name));
  if (lacking.length > 0) throw new BuyerMarkError("not_tagged", `the book lacks a usable ${lacking.join(", ")}`);
  const code = markCode(key, sale);
  const pageCount = doc.getPageCount();
  const pages = placementPages(key, sale, pageCount, placementCount);

  const { context } = doc;
  const oldInfo = infoOf(doc);
  const info = oldInfo ?? context.obj({});
  if (info.has(INFO_CODE)) throw new BuyerMarkError("already_marked", "the file already carries a code");
  info.set(INFO_CODE, PDFHexString.fromText(code));
  info.set(INFO_KEY_VERSION, PDFHexString.fromText(String(keyVersion)));
  if (!oldInfo) context.trailerInfo.Info = context.register(info);

  const font = context.register(context.obj({ Type: "Font", Subtype: "Type1", BaseFont: "Helvetica" }));
  for (const number of pages) {
    const page = doc.getPage(number - 1);
    const { x, y } = page.getMediaBox();
    const name = page.node.newFontDictionary(FONT_NAME, font);
    // Artifact: screen readers skip it. 3 Tr: the text is invisible, and a font that draws nothing need not be embedded (PDF/UA-1).
    // toFixed: a PDF number has no exponent, and JavaScript writes very small numbers with one.
    const stream = context.flateStream(`/Artifact BMC q BT 3 Tr ${name} ${FONT_PT} Tf ${(x + MARGIN_X_PT).toFixed(2)} ${(y + MARGIN_Y_PT).toFixed(2)} Td (${code}) Tj ET Q EMC\n`);
    // The page's own content may leave a changed position behind, so it is closed off first.
    page.node.wrapContentStreams(context.getPushGraphicsStateContentStream(), context.getPopGraphicsStateContentStream());
    page.node.addContentStream(context.register(stream));
  }
  const marked = await doc.save({ updateFieldAppearances: false, addDefaultPage: false });

  const found = await readMarks(marked);
  const complete =
    CODE_RE.test(code) &&
    found.info === code &&
    found.keyVersion === String(keyVersion) &&
    found.pageCount === pageCount &&
    found.tags.length === tags.length &&
    found.pages.size === pages.length &&
    pages.every((page) => found.pages.get(page)?.join() === code);
  if (!complete) throw new BuyerMarkError("incomplete", "the marked copy is not complete: a code, a page or a tag is missing");
  return { pdf: marked, code, pages, sha256: sha256Hex(marked) };
}
