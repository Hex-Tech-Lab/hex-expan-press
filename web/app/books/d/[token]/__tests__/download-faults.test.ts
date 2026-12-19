import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

// Audit H4 (2026-12-19): a paid buyer who cannot download must reach Sentry, with the same error id the buyer sees, and each
// read a buyer waits on carries a deadline.

const reportMock = vi.fn();
vi.mock("../../../../../../payments/src/fault_reporter", () => ({ reportPaymentFault: (...a: unknown[]) => reportMock(...a) }));

let admin: unknown = null;
vi.mock("../../../../../../payments/src/supabase_admin", () => ({ getSupabaseAdmin: vi.fn(async () => admin) }));

const { GET } = await import("../route");

const TOKEN = "A".repeat(43);
const ctx = { params: Promise.resolve({ token: TOKEN }) };
const req = () => new NextRequest(`https://expanpress.com/books/d/${TOKEN}`, { headers: { accept: "text/plain" } });

/** A PostgREST-like chain whose terminal maybeSingle answers `result`; records every abortSignal it is given. */
function chain(result: unknown, signals: AbortSignal[]) {
  const node: Record<string, unknown> = {};
  for (const m of ["select", "eq"]) node[m] = () => node;
  node.abortSignal = (s: AbortSignal) => {
    signals.push(s);
    return node;
  };
  node.maybeSingle = async () => result;
  return node;
}

describe("download route faults (audit H4)", () => {
  beforeEach(() => {
    reportMock.mockReset();
  });

  it("reports a missing admin client to Sentry and shows the buyer the same error id", async () => {
    admin = null;
    const res = await GET(req(), ctx);
    expect(res.status).toBe(500);
    expect(reportMock).toHaveBeenCalledTimes(1);
    const [, context] = reportMock.mock.calls[0] as [Error, { area: string; tags: Record<string, string> }];
    expect(context.area).toBe("delivery.download");
    expect(context.tags.path).toBe("admin_client_unavailable");
    expect(await res.text()).toContain(`ref ${context.tags.error_id}`);
  });

  it("reports a failed link lookup and bounds the read with an abort signal", async () => {
    const signals: AbortSignal[] = [];
    admin = { from: () => chain({ data: null, error: { message: "AbortError: timeout" } }, signals) };
    const res = await GET(req(), ctx);
    expect(res.status).toBe(500);
    expect(signals).toHaveLength(1);
    expect(reportMock.mock.calls[0][1]).toMatchObject({ area: "delivery.download", tags: { path: "link_lookup_failed" } });
    const err = reportMock.mock.calls[0][0] as Error;
    expect(err.message).not.toContain(TOKEN);
  });

  it("reports a product with no release file, naming the sale but never the token", async () => {
    const signals: AbortSignal[] = [];
    const future = new Date(Date.now() + 3_600_000).toISOString();
    admin = {
      from: (table: string) =>
        table === "download_events"
          ? chain({ data: { sale_id: "sale_1", product_id: "prod_1", expires_at: future }, error: null }, signals)
          : chain({ data: { release_path: null }, error: null }, signals),
    };
    const res = await GET(req(), ctx);
    expect(res.status).toBe(500);
    expect(signals).toHaveLength(2);
    expect(reportMock.mock.calls[0][1]).toMatchObject({ tags: { path: "release_file_missing" }, extra: { sale_id: "sale_1" } });
  });
});
