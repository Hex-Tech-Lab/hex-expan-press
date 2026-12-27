/**
 * Makes the buyer's own copy of one sale (ADR 0104): read the file that was bought, mark it, store it, read it back, record it.
 * Runs in the queued job, never in the webhook. Safe to repeat after a stop at any step, and it never ends with an unmarked file.
 */
import { BuyerMarkError, markForBuyer, sha256Hex, type BuyerMarkReason } from "./buyer_mark.ts";
import { FileTooLargeError } from "./release_bytes.ts";

export interface CopyRow {
  provider: string;
  sale_id: string;
  product_id: string;
  release_path: string;
  release_sha256: string;
  status: "pending" | "failed" | "built" | "purged";
  object_key: string | null;
  copy_sha256: string | null;
}

export interface CopyMark {
  code: string;
  key_version: number;
  placement_pages: number[];
  object_key: string;
  copy_sha256: string;
  copy_bytes: number;
  tier: "r2";
}

/** The private place for buyers' copies. Every method throws on a fault of the store. */
export interface CopyStore {
  /** Never replaces an object that is already there. */
  put(key: string, bytes: Uint8Array): Promise<"written" | "already_there">;
  /** Null when there is no object. */
  read(key: string): Promise<Uint8Array | null>;
  remove(key: string): Promise<void>;
}

/** "purged": the row was closed meanwhile, by a refund or an erasure, and nothing was written. */
export type RowWrite = "ok" | "purged";
/** "other_copy": another run of the job has made its own copy, and the row names that one. */
export type BuiltWrite = RowWrite | "other_copy";

export interface BuyerCopyDeps {
  store: CopyStore;
  /** The bytes of a release file, at most watermark.max_source_mb. */
  readRelease(path: string): Promise<Uint8Array>;
  /** Records the mark, or clears it with null. Called before the copy is stored, so that a stored copy always has a row that names it. */
  recordMark(mark: CopyMark | null): Promise<RowWrite>;
  /** Sets the row to built, if it still names this copy. */
  recordBuilt(objectKey: string): Promise<BuiltWrite>;
  key: Uint8Array;
  keyVersion: number;
  placementCount: number;
}

export type CopyFaultCode = BuyerMarkReason | "too_large" | "copy_purged" | "read_back_differs";

/** `lasting`: another try gives the same result, so an operator is needed. Any other error is worth another try. */
export class BuyerCopyError extends Error {
  override name = "BuyerCopyError";
  constructor(
    readonly code: CopyFaultCode,
    readonly lasting: boolean,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/** The address holds the copy's own SHA-256 and the name the buyer's browser saves. No sale id and no buyer data. */
export const copyKey = (sha256: string, releasePath: string): string => `sales/${sha256}/${releasePath.slice(releasePath.lastIndexOf("/") + 1)}`;

const matches = (bytes: Uint8Array | null, sha256: string): boolean => bytes !== null && sha256Hex(bytes) === sha256;

export async function makeBuyerCopy(row: CopyRow, deps: BuyerCopyDeps): Promise<void> {
  if (row.status === "built") return;
  if (row.status === "purged") {
    // A run that stored its copy and died before it could see the purge. Nothing else would ever delete that copy.
    if (row.object_key) await deps.store.remove(row.object_key);
    throw purged();
  }
  const { store } = deps;

  // An earlier run stopped after the store. Its copy is kept, also when a new version of the library would now write other bytes.
  if (row.object_key && row.copy_sha256 && matches(await store.read(row.object_key), row.copy_sha256)) return finish(row.object_key, deps);

  const copy = await mark(row, deps);
  const key = copyKey(copy.sha256, row.release_path);
  // The row is about to name another object, and nothing would ever find the first one again.
  if (row.object_key && row.object_key !== key) {
    await store.remove(row.object_key);
    if ((await deps.recordMark(null)) === "purged") throw purged();
  }
  const recorded = await deps.recordMark({
    code: copy.code,
    key_version: deps.keyVersion,
    placement_pages: copy.pages,
    object_key: key,
    copy_sha256: copy.sha256,
    copy_bytes: copy.pdf.byteLength,
    tier: "r2",
  });
  if (recorded === "purged") throw purged();
  if (!(await stored(key, copy, store))) {
    // The address holds the SHA-256 of the copy, so other bytes there are a damaged write and not another copy.
    await store.remove(key);
    if (!(await stored(key, copy, store))) {
      await store.remove(key);
      throw new BuyerCopyError("read_back_differs", true, "the copy reads back with other bytes, also after it was written again");
    }
  }
  await finish(key, deps);
}

/** Stores the copy and reads it back. False: other bytes are there. */
async function stored(key: string, copy: { pdf: Uint8Array; sha256: string }, store: CopyStore): Promise<boolean> {
  await store.put(key, copy.pdf);
  const bytes = await store.read(key);
  if (bytes === null) throw new Error("the copy was not there when it was read back");
  return sha256Hex(bytes) === copy.sha256;
}

const purged = () => new BuyerCopyError("copy_purged", true, "the copy of this sale was deleted and is not made again");

/**
 * The purge may have run while the copy was being stored, or a second run of the job may have named another copy. Neither could delete an
 * object that was not there yet, so that is done here.
 */
async function finish(key: string, deps: BuyerCopyDeps): Promise<void> {
  const written = await deps.recordBuilt(key);
  if (written === "ok") return;
  await deps.store.remove(key);
  if (written === "purged") throw purged();
  // Worth another try: the next run finds the copy that the row names.
  throw new Error("another run of the marking job made the copy of this sale");
}

async function mark(row: CopyRow, deps: BuyerCopyDeps): ReturnType<typeof markForBuyer> {
  try {
    return await markForBuyer({
      pdf: await deps.readRelease(row.release_path),
      approvedSha256: row.release_sha256,
      sale: { provider: row.provider, saleId: row.sale_id, productId: row.product_id },
      key: deps.key,
      keyVersion: deps.keyVersion,
      placementCount: deps.placementCount,
    });
  } catch (err) {
    if (err instanceof FileTooLargeError) throw new BuyerCopyError("too_large", true, err.message, { cause: err });
    if (err instanceof BuyerMarkError) throw new BuyerCopyError(err.reason, err.reason !== "bad_settings", err.message, { cause: err });
    throw err;
  }
}
