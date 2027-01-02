import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

// Audit H4 (2026-12-19): a paid buyer who cannot download must reach Sentry, with the same error id the buyer sees, and each
// read a buyer waits on carries a deadline.

const reportMock = vi.fn();
const saleIsRefunded = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => false));
vi.mock("../../../../../../payments/src/refund_mark", () => ({ saleIsRefunded, markSaleRefunded: vi.fn() }));
vi.mock("../../../../../../payments/src/fault_reporter", () => ({ reportPaymentFault: (...a: unknown[]) => reportMock(...a) }));

let admin: unknown = null;
vi.mock("../../../../../../payments/src/supabase_admin", () => ({ getSupabaseAdmin: vi.fn(async () => admin) }));

const signMock = vi.fn();
vi.mock("../../../../../../src/adapters/storage/r2.adapter", () => ({
  getDeliveryStorageAdapter: () => ({ createSignedDownloadUrl: (...a: unknown[]) => signMock(...a) }),
}));

const { GET } = await import("../route");
const { resetDownloadReportThrottle, redactDownloadTokens } = await import("../../../../../src/lib/download-faults");
const { GLOBAL } = await import("../../../../../../payments/src/settings_registry");

const TOKEN = "A".repeat(43);
const ctx = { params: Promise.resolve({ token: TOKEN }) };
const req = () => new NextRequest(`https://expanpress.com/books/d/${TOKEN}`, { headers: { accept: "text/plain" } });

/** A PostgREST-like chain whose terminal maybeSingle answers `result`; records every abortSignal it is given. */
function chain(result: unknown, signals: AbortSignal[]) {
  const node: Record<string, unknown> = {};
  for (const m of ["select", "eq", "insert"]) node[m] = () => node;
  node.abortSignal = (s: AbortSignal) => {
    signals.push(s);
    return node;
  };
  node.maybeSingle = async () => result;
  node.then = (resolve: (v: unknown) => unknown) => resolve({ error: null });
  return node;
}

describe("download route faults (audit H4)", () => {
  beforeEach(() => {
    reportMock.mockReset();
    signMock.mockReset();
    resetDownloadReportThrottle();
    vi.restoreAllMocks();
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
    // Nothing handed to the reporter (message, tags or extra) carries the token.
    expect(JSON.stringify(reportMock.mock.calls[0], (_k, v) => (v instanceof Error ? v.message : v))).not.toContain(TOKEN);
  });

  it("gives each buyer read the registry deadline, via AbortSignal.timeout", async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
    const signals: AbortSignal[] = [];
    admin = { from: () => chain({ data: null, error: null }, signals) };
    await GET(req(), ctx);
    expect(timeoutSpy).toHaveBeenCalledWith(GLOBAL.payments.buyer_db_read_timeout_ms);
    expect(signals[0]).toBe(timeoutSpy.mock.results[0].value);
  });

  it("reports a stalled signed-URL call at the deadline instead of hanging", async () => {
    vi.useFakeTimers();
    try {
      const future = new Date(Date.now() + 3_600_000).toISOString();
      admin = {
        from: (table: string) =>
          table === "download_events"
            ? chain({ data: { sale_id: "sale_1", product_id: "prod_1", expires_at: future }, error: null }, [])
            : chain({ data: { release_path: "rel/x.pdf" }, error: null }, []),
      };
      signMock.mockReturnValue(new Promise(() => undefined));
      const pending = GET(req(), ctx);
      await vi.advanceTimersByTimeAsync(GLOBAL.payments.buyer_db_read_timeout_ms + 1);
      const res = await pending;
      expect(res.status).toBe(500);
      expect(reportMock.mock.calls[0][1]).toMatchObject({ tags: { path: "signed_url_timeout" } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports an unexpected rejection with the buyer's ref instead of a raw 500", async () => {
    admin = { from: () => { throw new TypeError("boom"); } };
    const res = await GET(req(), ctx);
    expect(res.status).toBe(500);
    const [, context] = reportMock.mock.calls[0] as [Error, { tags: Record<string, string> }];
    expect(context.tags.path).toBe("unexpected");
    expect(await res.text()).toContain(`ref ${context.tags.error_id}`);
  });

  it("names the sale when an unexpected fault comes after the link is read", async () => {
    const future = new Date(Date.now() + 3_600_000).toISOString();
    admin = {
      from: (table: string) =>
        table === "download_events"
          ? chain({ data: { sale_id: "sale_1", product_id: "prod_1", expires_at: future }, error: null }, [])
          : chain({ data: { release_path: "rel/x.pdf" }, error: null }, []),
    };
    signMock.mockRejectedValue(new Error("signer down"));
    const res = await GET(req(), ctx);
    expect(res.status).toBe(500);
    expect(reportMock.mock.calls[0][1]).toMatchObject({ tags: { path: "unexpected" }, extra: { sale_id: "sale_1" } });
    // A second fault in the same minute is throttled; its console line still names the sale.
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await GET(req(), ctx)).status).toBe(500);
    expect(reportMock).toHaveBeenCalledTimes(1);
    expect(errors.mock.calls.flat().join(" ")).toMatch(/\(unexpected\) ref=\w+ sale_id=sale_1: .*throttled/);
  });

  it("reports one event per reason per minute, then counts what it skipped", async () => {
    admin = null;
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
    try {
      for (let i = 0; i < 5; i++) expect((await GET(req(), ctx)).status).toBe(500);
      expect(reportMock).toHaveBeenCalledTimes(1);
      expect(reportMock.mock.calls[0][1].extra).toEqual({});

      // The system clock is set back a day: the window still ends after one real minute.
      vi.setSystemTime(Date.now() - 86_400_000);
      vi.advanceTimersByTime(60_000);
      expect((await GET(req(), ctx)).status).toBe(500);
      expect(reportMock).toHaveBeenCalledTimes(2);
      expect(reportMock.mock.calls[1][1].extra).toEqual({ suppressed_since_last_report: 4 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("masks the token in a Sentry event's URL, headers, transaction and breadcrumbs", () => {
    const event = redactDownloadTokens({
      request: { url: `https://expanpress.com/books/d/${TOKEN}?x=1`, headers: { referer: `https://expanpress.com/books/d/${TOKEN}` } },
      transaction: `GET /books/d/${TOKEN}`,
      breadcrumbs: [{ message: `fetch /books/d/${TOKEN}`, data: { url: `/books/d/${TOKEN}` } }],
    });
    expect(JSON.stringify(event)).not.toContain(TOKEN);
    expect(event.request?.url).toBe("https://expanpress.com/books/d/[token]?x=1");
  });

  it("masks the token at any depth, percent-encoded, in span attributes and in a cyclic payload, and keeps the rest", () => {
    const metadata = { live: new Map() };
    const input: Record<string, unknown> = {
      name: "GET /books/[handle]/thanks",
      attributes: { "url.path": `/books/d/${TOKEN}`, "url.full": `https://x.test/go?to=%2Fbooks%2Fd%2F${TOKEN}%3Fa`, "http.response.status_code": 500 },
      breadcrumbs: [{ data: { from: `/books/d/${TOKEN}`, nested: { list: [`/books/d/${TOKEN}#f`] } } }],
      sdkProcessingMetadata: metadata,
    };
    input.self = input;
    const out = redactDownloadTokens(input) as typeof input & { attributes: Record<string, unknown> };
    expect(out.self).toBe(out);
    expect(out.sdkProcessingMetadata).toBe(metadata);
    expect(JSON.stringify({ ...out, self: null, sdkProcessingMetadata: null })).not.toContain(TOKEN);
    expect(out.name).toBe("GET /books/[handle]/thanks");
    expect(out.attributes["url.full"]).toBe("https://x.test/go?to=%2Fbooks%2Fd%2F[token]%3Fa");
    expect(out.attributes["http.response.status_code"]).toBe(500);
    expect((input.attributes as Record<string, unknown>)["url.path"]).toContain(TOKEN); // the caller's object is not changed
  });

  it("drops the query from the two fields that Next.js fills with the whole page address, and from no other", () => {
    const out = redactDownloadTokens({
      contexts: { nextjs: { request_path: "/books?email=a%40b.c", router_path: "/books" } },
      attributes: { "http.target": { value: "/checkout/x?email=a%40b.c", type: "string" }, "http.status_code": 500 },
      data: { "http.target": "/books?email=a%40b.c" },
      extra: { note: "why? because", "http.target": null },
    });
    expect(out).toEqual({
      contexts: { nextjs: { request_path: "/books", router_path: "/books" } },
      attributes: { "http.target": { value: "/checkout/x", type: "string" }, "http.status_code": 500 },
      data: { "http.target": "/books" },
      extra: { note: "why? because", "http.target": null },
    });
    const loop: Record<string, unknown> = {};
    loop.value = loop;
    const kept = redactDownloadTokens({ request_path: loop }) as { request_path: Record<string, unknown> };
    expect(kept.request_path.value).toBe(kept.request_path); // a value that holds itself ends the walk, not the report
  });

  it("masks the token when only some of the slashes are percent-encoded", () => {
    expect(redactDownloadTokens(`/books%2Fd/${TOKEN}`)).toBe("/books%2Fd/[token]");
    expect(redactDownloadTokens(`%2Fbooks/d%2F${TOKEN}`)).toBe("%2Fbooks/d%2F[token]");
    expect(redactDownloadTokens(`/d%2F${TOKEN}`)).toBe("/d%2F[token]");
  });

  it("masks the legacy /d/{token} path, and only for a token-shaped segment", () => {
    expect(redactDownloadTokens(`https://expanpress.com/d/${TOKEN}?x=1`)).toBe("https://expanpress.com/d/[token]?x=1");
    expect(redactDownloadTokens(`GET /d/${TOKEN}/`)).toBe("GET /d/[token]/");
    expect(redactDownloadTokens(`https://x.test/go?to=%2Fd%2F${TOKEN}%3Fa`)).toBe("https://x.test/go?to=%2Fd%2F[token]%3Fa");
    for (const path of ["/d/readme", `/d/${TOKEN.slice(1)}`, `/d/${TOKEN}A`, `/add/${TOKEN}`]) expect(redactDownloadTokens(path)).toBe(path);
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

  const liveLink = () => chain({ data: { sale_id: "s1", product_id: "p1", expires_at: new Date(Date.now() + 3600e3).toISOString(), release_path: "r.pdf" }, error: null }, []);

  it("a refunded sale gets 410 Gone on a link that has not expired: even when the refund lands mid-request", async () => {
    admin = { from: liveLink };
    let refunded = false;
    // The refund lands after signing and before the redirect: the last step still sees it.
    signMock.mockReset().mockImplementationOnce(async () => {
      refunded = true;
      return "https://files.example/secret";
    });
    saleIsRefunded.mockImplementationOnce(async () => refunded);
    const res = await GET(req(), ctx);
    expect(res.status).toBe(410);
    expect(res.headers.get("location")).toBeNull();
    const body = await res.text();
    expect(body).toContain("switched off after a full refund");
    expect(body).not.toContain("files.example");
    expect(saleIsRefunded).toHaveBeenLastCalledWith(admin, "s1", expect.any(AbortSignal));
  });

  it("a failed refund lookup serves nothing and is reported", async () => {
    admin = { from: liveLink };
    saleIsRefunded.mockRejectedValueOnce(new Error("refund mark: lookup failed: down"));
    signMock.mockResolvedValueOnce("https://files.example/secret");
    const res = await GET(req(), ctx);
    expect(res.status).toBe(500);
    expect(res.headers.get("location")).toBeNull();
    expect(await res.text()).not.toContain("files.example");
    expect(reportMock).toHaveBeenCalledTimes(1);
  });
});
