import { PDFDocument, PDFName, PDFString } from "@cantoo/pdf-lib";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { copyKey, makeBuyerCopy, type BuyerCopyDeps, type CopyMark, type CopyRow } from "../src/buyer_copy.ts";
import { readMarks, sha256Hex } from "../src/buyer_mark.ts";
import { FileTooLargeError } from "../src/release_bytes.ts";

const PATH = "release/x/ExpanPress_Sample_2027.pdf";
let book: Uint8Array;
let objects: Map<string, Uint8Array>;
let steps: string[];
let recorded: CopyMark | null;
let row: CopyRow;
let deps: BuyerCopyDeps;

beforeAll(async () => {
  const doc = await PDFDocument.create({ updateMetadata: false });
  for (let i = 0; i < 6; i++) doc.addPage([400, 600]).drawText(`Page ${i + 1}`);
  const { context, catalog } = doc;
  catalog.set(PDFName.of("StructTreeRoot"), context.register(context.obj({ K: [context.obj({ S: "Document" })] })));
  catalog.set(PDFName.of("MarkInfo"), context.obj({ Marked: true }));
  catalog.set(PDFName.of("Lang"), PDFString.of("en"));
  catalog.set(PDFName.of("Metadata"), context.register(context.stream("<x/>")));
  book = await doc.save();
});

beforeEach(() => {
  objects = new Map();
  steps = [];
  recorded = null;
  row = { provider: "whop", sale_id: "pay_1", product_id: "p1", release_path: PATH, release_sha256: sha256Hex(book), status: "pending", object_key: null, copy_sha256: null };
  deps = {
    store: {
      put: async (key, bytes) => {
        steps.push("put");
        if (objects.has(key)) return "already_there";
        objects.set(key, bytes);
        return "written";
      },
      read: async (key) => (steps.push("read"), objects.get(key) ?? null),
      remove: async (key) => void (steps.push("remove"), objects.delete(key)),
    },
    readRelease: async (path) => (steps.push(`release ${path}`), book),
    recordMark: async (mark) => (steps.push(mark ? "mark" : "clear"), (recorded = mark), "ok"),
    recordBuilt: async () => (steps.push("built"), "ok"),
    key: new Uint8Array(32).fill(1),
    keyVersion: 1,
    placementCount: 3,
  };
});

/** The row as the next run finds it after this one stopped. */
const nextRow = (): CopyRow => ({ ...row, object_key: recorded!.object_key, copy_sha256: recorded!.copy_sha256 });
const fault = (run: Promise<unknown>) => run.then(() => null, (err) => ({ code: err.code, lasting: err.lasting, message: err.message }));

describe("makeBuyerCopy", () => {
  it("names the copy in the row before it is stored, and calls it built only after it was read back", async () => {
    await makeBuyerCopy(row, deps);
    expect(steps).toEqual([`release ${PATH}`, "mark", "put", "read", "built"]);
    expect([...objects.keys()]).toEqual([recorded!.object_key]);
    expect(recorded!.object_key).toBe(`sales/${recorded!.copy_sha256}/ExpanPress_Sample_2027.pdf`);
    const stored = objects.get(recorded!.object_key)!;
    expect(sha256Hex(stored)).toBe(recorded!.copy_sha256);
    expect(stored.byteLength).toBe(recorded!.copy_bytes);
    expect((await readMarks(stored)).info).toBe(recorded!.code);
    expect(copyKey("a", "b.pdf")).toBe("sales/a/b.pdf");
  });

  it("does nothing for a copy that is built, and refuses one that was deleted", async () => {
    await makeBuyerCopy({ ...row, status: "built" }, deps);
    expect(steps).toEqual([]);
    expect(await fault(makeBuyerCopy({ ...row, status: "purged" }, deps))).toMatchObject({ code: "copy_purged", lasting: true });
    expect(steps).toEqual([]);
  });

  it.each(["recordMark", "put", "recordBuilt"] as const)("a run that stops at %s is finished by the next one, with one copy in the store", async (at) => {
    const whole = { ...deps, store: { ...deps.store } };
    const stop = async () => {
      throw new Error("stopped");
    };
    const broken = at === "put" ? { ...deps, store: { ...deps.store, put: stop } } : { ...deps, [at]: stop };
    await expect(makeBuyerCopy(row, broken)).rejects.toThrow("stopped");
    await makeBuyerCopy(at === "recordMark" ? row : nextRow(), whole);
    expect(steps.at(-1)).toBe("built");
    expect(objects.size).toBe(1);
  });

  it("keeps the stored copy of an earlier run, even when the same mark would now give other bytes", async () => {
    await makeBuyerCopy(row, deps);
    const first = nextRow();
    steps = [];
    await makeBuyerCopy(first, { ...deps, placementCount: 5 });
    expect(steps).toEqual(["read", "built"]);
  });

  it("removes the object an earlier run named before the row names another one", async () => {
    await makeBuyerCopy(row, deps);
    const first = nextRow();
    objects.set(first.object_key!, new Uint8Array([1]));
    steps = [];
    await makeBuyerCopy(first, { ...deps, placementCount: 5 });
    expect(steps).toEqual(["read", `release ${PATH}`, "remove", "clear", "mark", "put", "read", "built"]);
    expect([...objects.keys()]).toEqual([recorded!.object_key]);
  });

  it("two runs at the same time end with the same single copy", async () => {
    await Promise.all([makeBuyerCopy(row, deps), makeBuyerCopy(row, deps)]);
    expect(objects.size).toBe(1);
    expect(steps.filter((step) => step === "built")).toHaveLength(2);
  });

  it("a sale that is purged before the mark is recorded stores nothing", async () => {
    deps.recordMark = async () => "purged";
    expect(await fault(makeBuyerCopy(row, deps))).toMatchObject({ code: "copy_purged", lasting: true });
    expect(objects.size).toBe(0);
  });

  it("a sale that is purged while an older mark is cleared stores nothing", async () => {
    await makeBuyerCopy(row, deps);
    const first = nextRow();
    objects.set(first.object_key!, new Uint8Array([1]));
    deps.recordMark = async () => "purged";
    expect(await fault(makeBuyerCopy(first, { ...deps, placementCount: 5 }))).toMatchObject({ code: "copy_purged" });
    expect(objects.size).toBe(0);
  });

  it.each(["first run", "run that finds the copy of an earlier one"])("a sale that is purged while its copy is stored leaves no object behind (%s)", async (run) => {
    if (run !== "first run") {
      await makeBuyerCopy(row, deps);
      row = nextRow();
    }
    deps.recordBuilt = async () => "purged";
    expect(await fault(makeBuyerCopy(row, deps))).toMatchObject({ code: "copy_purged", lasting: true });
    expect(objects.size).toBe(0);
  });

  it("a second run that named another copy meanwhile leaves only that one, and the job is tried again", async () => {
    objects.set("sales/other/b.pdf", new Uint8Array([1]));
    deps.recordBuilt = async () => "other_copy";
    expect(await fault(makeBuyerCopy(row, deps))).toMatchObject({ code: undefined, message: expect.stringContaining("another run") });
    expect([...objects.keys()]).toEqual(["sales/other/b.pdf"]);
  });

  it.each<[string, () => void, string, boolean]>([
    ["another file than the one bought", () => (row.release_sha256 = "0".repeat(64)), "wrong_sha", true],
    ["a file that is too large", () => (deps.readRelease = async () => { throw new FileTooLargeError("too large"); }), "too_large", true],
    ["a book that is too short", () => (deps.placementCount = 7), "too_short", true],
    ["a site without a usable key", () => (deps.key = new Uint8Array(5)), "bad_settings", false],
  ])("%s: nothing is stored or recorded", async (_case, arrange, code, lasting) => {
    arrange();
    expect(await fault(makeBuyerCopy(row, deps))).toMatchObject({ code, lasting });
    expect(objects.size).toBe(0);
    expect(recorded).toBeNull();
    expect(steps).not.toContain("built");
  });

  it("a fault of a store is passed on as it is, so the job is repeated", async () => {
    deps.readRelease = async () => { throw new Error("HTTP 503 Service Unavailable"); };
    expect(await fault(makeBuyerCopy(row, deps))).toEqual({ code: undefined, lasting: undefined, message: "HTTP 503 Service Unavailable" });
  });

  it("a damaged write is repeated once, and only a second one needs an operator", async () => {
    const whole = deps.store.read;
    let damaged = 1;
    deps.store.read = async (key) => (await whole(key)) && (damaged-- > 0 ? new Uint8Array([9]) : whole(key));
    await makeBuyerCopy(row, deps);
    expect(steps.at(-1)).toBe("built");
    expect(steps).toContain("remove");
    damaged = 2;
    objects.clear();
    steps = [];
    expect(await fault(makeBuyerCopy(row, deps))).toMatchObject({ code: "read_back_differs", lasting: true });
    expect(objects.size).toBe(0);
    expect(steps).not.toContain("built");
  });

  it("a copy that is gone when it is read back is worth another try", async () => {
    deps.store.read = async () => null;
    expect(await fault(makeBuyerCopy(row, deps))).toMatchObject({ lasting: undefined, message: expect.stringContaining("was not there") });
    expect(steps).not.toContain("built");
  });

  it("a sale that was purged after a run stored its copy and died: the next run deletes the copy", async () => {
    deps.recordBuilt = async () => { throw new Error("stopped"); };
    await expect(makeBuyerCopy(row, deps)).rejects.toThrow("stopped");
    expect(objects.size).toBe(1);
    expect(await fault(makeBuyerCopy({ ...nextRow(), status: "purged" }, deps))).toMatchObject({ code: "copy_purged", lasting: true });
    expect(objects.size).toBe(0);
  });
});
