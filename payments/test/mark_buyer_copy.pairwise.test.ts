// markBuyerCopy against every row of docs/testing/pairwise/buyer_mark_job.model.txt that gets past the signature and the body (the route's part).
import { readFileSync } from "node:fs";
import { PDFDocument, PDFName, PDFString } from "@cantoo/pdf-lib";
import { beforeAll, describe, expect, it } from "vitest";
import { markBuyerCopy, MarkCopyStoppedError, type MarkBuyerCopyDeps } from "../../src/use_cases/billing/mark_buyer_copy.ts";
import type { CopyMark, CopyRow } from "../src/buyer_copy.ts";
import { sha256Hex } from "../src/buyer_mark.ts";
import { DeliveryBlockedError, DeliveryPendingError } from "../src/delivery_errors.ts";
import { FileTooLargeError } from "../src/release_bytes.ts";

const JOB = { provider: "whop", saleId: "pay_1", productAlias: "prod_1" };
type Row = Record<string, string>;
const lines = readFileSync(new URL("../../docs/testing/pairwise/buyer_mark_job.rows.tsv", import.meta.url), "utf8").trim().split(/\r?\n/);
const names = lines[0].split("\t");
const all: Row[] = lines.slice(1).map((line) => Object.fromEntries(line.split("\t").map((value, i) => [names[i], value])));
const cases = all.filter((r) => r.Signature === "valid" && r.Body === "ok");

const books: Record<string, Uint8Array> = {};
async function book(kind: string): Promise<Uint8Array> {
  const doc = await PDFDocument.create({ updateMetadata: false });
  for (let i = 0; i < (kind === "too_short" ? 2 : 6); i++) doc.addPage([400, 600]).drawText(`Page ${i + 1}`);
  const { context, catalog } = doc;
  if (kind !== "untagged") catalog.set(PDFName.of("StructTreeRoot"), context.register(context.obj({ K: [context.obj({ S: "Document" })] })));
  catalog.set(PDFName.of("MarkInfo"), context.obj({ Marked: true }));
  catalog.set(PDFName.of("Lang"), PDFString.of("en"));
  catalog.set(PDFName.of("Metadata"), context.register(context.stream("<x/>")));
  if (kind === "signed") context.register(context.obj({ Type: "Sig", ByteRange: [0, 1, 2, 3], Contents: "x" }));
  if (kind === "encrypted") doc.encrypt({ userPassword: "u", ownerPassword: "o" });
  return doc.save();
}
beforeAll(async () => {
  for (const kind of ["approved", "too_short", "untagged", "signed", "encrypted"]) books[kind] = await book(kind);
});

const LASTING: Record<string, string> = { wrong_sha: "wrong_sha", too_large: "too_large", too_short: "too_short", untagged: "not_tagged", signed: "signed", encrypted: "unreadable" };

/** What one run must end with, read from the row alone. */
function expected(r: Row): "done" | "closed" | "retry" | { stopped: string } {
  if (r.Row === "read_fails") return "retry";
  if (r.Row === "absent") return { stopped: "row_missing" };
  if (r.Refund !== "none" && r.Refund !== "before_email") return "closed";
  if (LASTING[r.Source]) return { stopped: LASTING[r.Source] };
  if (r.Source === "read_fails" || r.Source === "range_error" || r.Store === "fails" || r.RowWrite === "fails") return "retry";
  if (r.Store === "read_back_differs") return { stopped: "read_back_differs" };
  if (r.Contact === "read_fails") return "retry";
  if (r.Contact === "absent") return { stopped: "no_contact" };
  if (r.Refund === "before_email") return "closed";
  if (r.Email === "sent" || r.Email === "already_sent") return "done";
  if (r.Email === "unknown") return "retry";
  return { stopped: r.Email === "product_changed" ? "product_changed" : "email_refused" };
}

function world(r: Row, lastTry: boolean) {
  const objects = new Map<string, Uint8Array>();
  const log = { sent: 0, failed: [] as string[], mark: null as CopyMark | null, built: r.Row === "built", cleared: false };
  const source = books[r.Source] ?? books.approved;
  const closed = r.Refund === "after_a_stop";
  if (closed) objects.set("sales/old/b.pdf", new Uint8Array([1]));
  const row: CopyRow = {
    provider: "whop",
    sale_id: "pay_1",
    product_id: "p1",
    release_path: "release/x/Book.pdf",
    release_sha256: r.Source === "wrong_sha" ? "0".repeat(64) : sha256Hex(source),
    status: closed ? "purged" : (r.Row as CopyRow["status"]),
    object_key: closed ? "sales/old/b.pdf" : null,
    copy_sha256: closed ? "1".repeat(64) : null,
  };
  let puts = 0;
  const deps: MarkBuyerCopyDeps = {
    readRow: async () => {
      if (r.Row === "read_fails") throw new Error("database is down");
      return r.Row === "absent" ? null : row;
    },
    saleRefunded: async () => r.Refund === "before_mark",
    readRelease: async () => {
      if (r.Source === "read_fails") throw new Error("HTTP 503 Service Unavailable");
      if (r.Source === "too_large") throw new FileTooLargeError("the file is larger than allowed");
      // The library throws it in the same step. That marking passes it on is tested in buyer_mark.test.ts.
      if (r.Source === "range_error") throw new RangeError("Array buffer allocation failed");
      return source;
    },
    store: {
      put: async (key, bytes) => {
        if (r.Store === "fails") throw new Error("PUT answered 500 Internal Server Error");
        const damaged = r.Store === "read_back_differs" || (r.Store === "other_there" && puts === 0);
        puts++;
        if (r.Store === "same_there" || !damaged) {
          const there = objects.has(key) || r.Store === "same_there";
          objects.set(key, bytes);
          return there ? "already_there" : "written";
        }
        objects.set(key, new Uint8Array([0]));
        return "already_there";
      },
      read: async (key) => objects.get(key) ?? null,
      remove: async (key) => void objects.delete(key),
    },
    recordMark: async (mark) => {
      if (r.RowWrite === "fails") throw new Error("database is down");
      log.mark = mark;
      return "ok";
    },
    recordBuilt: async () => {
      if (r.Refund === "while_storing") return "purged";
      log.built = true;
      return "ok";
    },
    recordFailed: async (code) => void log.failed.push(code),
    recordSent: async () => void (log.cleared = true),
    buyerEmail: async () => {
      if (r.Contact === "read_fails") throw new Error("database is down");
      return r.Contact === "stored" ? "a@b.test" : null;
    },
    deliver: async () => {
      if (r.Refund === "before_email") return "refunded";
      if (r.Email === "already_sent") return "duplicate";
      if (r.Email === "unknown") throw new DeliveryPendingError("pay_1", new Error("no answer"));
      if (r.Email === "refused") throw new DeliveryBlockedError("no_email", "pay_1");
      if (r.Email === "product_changed") throw new DeliveryBlockedError("product_changed", "pay_1");
      log.sent++;
      return "sent";
    },
    key: new Uint8Array(32).fill(1),
    keyVersion: 1,
    placementCount: 3,
    lastTry,
  };
  return { deps, log, objects };
}

describe("the marking job, every pair of the model", () => {
  it("the table has rows for every kind of end", () => {
    expect(cases.length).toBeGreaterThan(35);
    const ends = cases.map(expected);
    for (const end of ["done", "closed", "retry"]) expect(ends).toContain(end);
    expect(new Set(ends.map((e) => (typeof e === "object" ? e.stopped : e))).size).toBeGreaterThan(10);
  });

  it.each(cases.map((r) => [names.slice(3).map((n) => r[n]).join(" "), r] as const))("%s", async (_name, r) => {
    const end = expected(r);
    const { deps, log, objects } = world(r, false);
    const run = markBuyerCopy(JOB, deps);
    if (typeof end === "object") {
      await expect(run).rejects.toMatchObject({ name: "MarkCopyStoppedError", code: end.stopped });
      expect(log.failed).toEqual(end.stopped === "row_missing" ? [] : [end.stopped]);
    } else if (end === "retry") {
      const err = await run.then(() => null, (e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(MarkCopyStoppedError);
      expect(log.failed).toEqual([]);
    } else {
      expect(await run).toBe(end);
      expect(log.failed).toEqual([]);
    }
    expect(log.sent).toBe(end === "done" && r.Refund === "none" && r.Email === "sent" ? 1 : 0);
    if (log.sent > 0) expect(log.built).toBe(true);
    // Only a run that got through may clear the fault of an earlier one.
    expect(log.cleared).toBe(end === "done");
    // A refund that lands after the marking: the daily clean-up closes the row and deletes the file.
    if (end === "closed" && r.Refund !== "before_email") expect([...objects.keys()]).toEqual([]);
    // A stored copy always has a row that names it.
    for (const key of objects.keys()) expect(key).toBe(log.mark?.object_key);
  });

  it.each(cases.filter((r) => expected(r) === "retry" && r.Row !== "read_fails").map((r) => [names.slice(3).map((n) => r[n]).join(" "), r] as const))("on the last try it is recorded as failed: %s", async (_name, r) => {
    const { deps, log } = world(r, true);
    await expect(markBuyerCopy(JOB, deps)).rejects.toMatchObject({ code: "tries_used_up" });
    expect(log.failed).toEqual(["tries_used_up"]);
  });

  it("a failure that cannot be written to the row keeps its reason and stays open for another try", async () => {
    const { deps } = world({ ...cases[0], Source: "wrong_sha", Row: "pending", Refund: "none", Store: "written", RowWrite: "ok" }, false);
    deps.recordFailed = async () => Promise.reject(new Error("database is down"));
    const err = await markBuyerCopy(JOB, deps).catch((e: unknown) => e as Error);
    expect(err).not.toBeInstanceOf(MarkCopyStoppedError);
    expect((err as Error).message).toMatch(/SHA-256 differs; and that could not be written/);
  });
});
