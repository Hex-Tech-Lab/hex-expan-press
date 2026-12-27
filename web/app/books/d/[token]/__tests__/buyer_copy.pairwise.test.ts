// GET /books/d/{token} against every row of docs/testing/pairwise/buyer_copy_download.model.txt.
import { readFileSync } from "node:fs";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ from: vi.fn(), refunded: vi.fn(), report: vi.fn(), signShared: vi.fn(), inserted: [] as Record<string, unknown>[] }));
vi.mock("../../../../../../payments/src/refund_mark", () => ({ saleIsRefunded: h.refunded }));
vi.mock("../../../../../../payments/src/supabase_admin", () => ({ getSupabaseAdmin: async () => ({ from: h.from }) }));
vi.mock("../../../../../../payments/src/fault_reporter", () => ({ reportPaymentFault: h.report }));
vi.mock("../../../../../../src/adapters/storage/r2.adapter", async (original) => ({
  ...(await original<object>()),
  getDeliveryStorageAdapter: () => ({ createSignedDownloadUrl: h.signShared }),
}));
vi.mock("../../../../../src/lib/download-faults", () => ({ takeReportSlot: () => ({ report: true, suppressed: 0 }) }));
import { GLOBAL } from "../../../../../../payments/src/settings_registry";
import { GET } from "../route";

type Row = Record<"Link" | "Switch" | "Row" | "Refund" | "Copies", string>;
const [head, ...lines] = readFileSync(new URL("../../../../../../docs/testing/pairwise/buyer_copy_download.rows.tsv", import.meta.url), "utf8").trim().split(/\r?\n/).map((l) => l.split("\t"));
const cases = lines.map((line) => Object.fromEntries(line.map((value, i) => [head[i], value])) as Row);
const TOKEN = "A".repeat(43);
const KEY = "sales/abc/Book.pdf";
const SHARED = "https://shared.example.test/release/Book.pdf";
const REQUIRED = ["R2_ACCOUNT_ID", "R2_COPIES_ACCESS_KEY_ID", "R2_COPIES_SECRET_ACCESS_KEY", "R2_COPIES_BUCKET_NAME"];

function setUp(r: Row, linkRow: Record<string, unknown> = { copy_required: r.Link === "copy_required" }) {
  for (const name of REQUIRED) vi.stubEnv(name, r.Copies === "not_configured" ? "" : "copies");
  vi.spyOn(GLOBAL.watermark, "enabled", "get").mockReturnValue(r.Switch === "on");
  h.refunded.mockResolvedValue(r.Refund === "full");
  h.signShared.mockResolvedValue(SHARED);
  vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: r.Copies === "ok" ? 200 : r.Copies === "object_missing" ? 404 : 503 })));
  const answers: Record<string, { data: unknown; error: unknown }> = {
    download_events: { data: { sale_id: "pay_1", product_id: "p1", expires_at: new Date(Date.now() + 60_000).toISOString(), ...linkRow }, error: null },
    products: { data: { release_path: "release/Book.pdf" }, error: null },
    sale_artifacts:
      r.Row === "read_fails"
        ? { data: null, error: { code: "22P02", message: "row of buyer-sentinel" } }
        : { data: r.Row === "absent" ? null : { status: r.Row, object_key: r.Row === "built" || r.Row === "purged" ? KEY : null }, error: null },
  };
  h.from.mockImplementation((table: string) => {
    const query = { select: () => query, eq: () => query, abortSignal: () => query, maybeSingle: async () => answers[table] };
    return { ...query, insert: async (row: Record<string, unknown>) => (h.inserted.push(row), { error: null }) };
  });
}
const get = () => GET(new NextRequest(`https://books.example.test/books/d/${TOKEN}`), { params: Promise.resolve({ token: TOKEN }) });

function expected(r: Row): "own copy" | "shared file" | 410 | 500 {
  if (r.Refund === "full") return 410;
  if (r.Link === "shared_file") return "shared file";
  if (r.Row === "purged") return 410;
  return r.Row === "built" && r.Copies === "ok" ? "own copy" : 500;
}

beforeEach(() => {
  vi.resetAllMocks();
  h.inserted.length = 0;
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("which file a link serves, every pair of the model", () => {
  it.each(cases.map((r) => [Object.values(r).join(" "), r] as const))("%s", async (_name, r) => {
    setUp(r);
    const res = await get();
    const end = expected(r);
    const location = res.headers.get("location") ?? "";
    if (typeof end === "number") {
      expect([res.status, location]).toEqual([end, ""]);
      expect(h.inserted).toEqual([]);
      expect(h.report).toHaveBeenCalledTimes(end === 500 ? 1 : 0);
      // What Postgres says can quote a row.
      expect(JSON.stringify(h.report.mock.calls.map(([err]) => String(err)))).not.toContain("buyer-sentinel");
      if (end === 500 && (r.Copies === "not_configured" || r.Copies === "fails")) expect(h.report.mock.calls[0][1].tags).toMatchObject({ path: "copy_store_failed" });
      return;
    }
    expect(res.status).toBe(302);
    expect(h.inserted).toEqual([expect.objectContaining({ sale_id: "pay_1", event_type: "download_completed" })]);
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    if (end === "shared file") expect(location).toBe(SHARED);
    else expect(new URL(location).pathname).toBe(`/copies/${KEY}`);
    // The two kinds of file never touch each other's store.
    expect(h.signShared).toHaveBeenCalledTimes(end === "shared file" ? 1 : 0);
  });

  const plain: Row = { Link: "copy_required", Switch: "on", Row: "built", Refund: "none", Copies: "ok" };

  it("a refund answers 410 also when the copy was never built", async () => {
    setUp({ ...plain, Row: "pending", Refund: "full" });
    expect((await get()).status).toBe(410);
    expect(h.report).not.toHaveBeenCalled();
  });

  it("a refund that takes the copy away during the lookup answers 410 and is no fault", async () => {
    setUp({ ...plain, Copies: "object_missing" });
    h.refunded.mockResolvedValueOnce(false).mockResolvedValue(true);
    expect((await get()).status).toBe(410);
    expect(h.report).not.toHaveBeenCalled();
  });

  it("a refund that lands while the copy is looked up is still seen", async () => {
    setUp(plain);
    h.refunded.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    expect((await get()).status).toBe(410);
    expect(h.inserted).toEqual([]);
  });

  it.each([[{}], [{ copy_required: null }]])("a link from before marked copies serves the shared file: %j", async (linkRow) => {
    setUp(plain, linkRow);
    expect((await get()).headers.get("location")).toBe(SHARED);
    expect(h.from).not.toHaveBeenCalledWith("sale_artifacts");
  });
});
