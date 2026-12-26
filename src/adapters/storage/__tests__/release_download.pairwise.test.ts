// Which copy of a release file a buyer gets. Rows: docs/testing/pairwise/release_download.model.txt; rules: ADR 0063 item 9 and amendment 2.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GLOBAL } from "../../../../payments/src/settings_registry";
import { CompositeStorageAdapter, R2StorageAdapter, SOURCE_ETAG_HEADER, SupabaseStorageAdapter } from "../r2.adapter";

const pairwise = (kind: string) => fileURLToPath(new URL(`../../../../docs/testing/pairwise/release_download.${kind}`, import.meta.url));
const rowsText = readFileSync(pairwise("rows.tsv"), "utf8");
const rows = rowsText.trim().split("\n").slice(1).map((line) => line.trim().split("\t") as [string, string, string]);

const PATHS: Record<string, string> = { fingerprint: `release/${"a".repeat(64)}/Book.pdf`, plain: "release/book_1.pdf" };
const SUPABASE = "https://supabase.example/signed";
const SOURCE = '"src-1"';
const head = (status: number, marker?: string) => new Response(null, { status, headers: marker ? { [SOURCE_ETAG_HEADER]: marker } : {} });
const R2: Record<string, () => Promise<Response>> = {
  marked: async () => head(200, SOURCE),
  other: async () => head(200, '"src-old"'),
  unmarked: async () => head(200),
  missing: async () => head(404),
  down: async () => head(500),
  hung: () => new Promise<never>(() => {}),
};
const LISTING: Record<string, () => Promise<string | null>> = {
  listed: async () => SOURCE,
  unlisted: async () => null,
  listing_fails: async () => { throw new Error("listing down"); },
};
/** The reason in the report, by the R2 state, where the R2 copy is not served at any address. */
const NO_R2: Record<string, string> = { unmarked: "no source ETag marker", missing: "R2 has no copy", down: "HEAD object returned status 500", hung: "R2 did not answer" };
/** The reason for a marked copy at an address without a SHA-256, by the state of the source. */
const STALE: Record<string, string> = { listed: "R2 copy is stale", unlisted: "source ETag unknown", listing_fails: "listing down" };

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.useFakeTimers();
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("the copy of a release file a buyer gets", () => {
  it.each(rows)("address %s, R2 %s, source %s", async (address, r2, source) => {
    const path = PATHS[address];
    const resolveSourceEtag = vi.fn(LISTING[source]);
    const createSignedUrl = vi.fn(async (file: string) => ({ data: { signedUrl: `${SUPABASE}/${file}` }, error: null }));
    const adapter = new CompositeStorageAdapter(
      new R2StorageAdapter({ accountId: "acc", accessKeyId: "ak", secretAccessKey: "sk", bucket: "b", fetchImpl: vi.fn(R2[r2]) as unknown as typeof fetch, resolveSourceEtag }),
      new SupabaseStorageAdapter({ storage: { from: () => ({ createSignedUrl, list: vi.fn() }) } } as never, "release-files"),
    );

    const pending = adapter.createSignedDownloadUrl(path, 300);
    await vi.advanceTimersByTimeAsync(GLOBAL.payments.buyer_db_read_timeout_ms);
    const url = await pending;

    const reported = warn.mock.calls.map((call: unknown[]) => String(call[0])).join("\n");
    // A marked copy at an address with a SHA-256 is the approved file whatever the source holds. Any other copy must match the source.
    const trusted = address === "fingerprint" && (r2 === "marked" || r2 === "other");
    const fromR2 = trusted || (r2 === "marked" && source === "listed");
    if (fromR2) {
      expect(url).toContain(`https://acc.r2.cloudflarestorage.com/b/${path}?`);
      expect(createSignedUrl).not.toHaveBeenCalled();
      expect(reported).toBe("");
    } else {
      expect(url).toBe(`${SUPABASE}/${path}`);
      expect(reported).toContain(NO_R2[r2] ?? STALE[source]);
    }
    if (trusted || r2 in NO_R2) expect(resolveSourceEtag).not.toHaveBeenCalled();
  });

  it("has the rows PICT makes from the model", () => {
    expect(execFileSync("/usr/local/bin/pict", [pairwise("model.txt")], { encoding: "utf8" })).toBe(rowsText);
  });
});
