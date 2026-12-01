// A download link is served on a production deployment only when its sale is recorded as production. A sandbox link, or a
// link with no recorded environment (NULL), is refused as 404 Not Found there (fail closed). Where sandbox checkout is
// allowed (non-production runtime), the sandbox gate lets it through. The Supabase fake below honours select projection
// and eq filters over real rows, so a query that stops requesting the environment column fails these tests.
// Storage and the network are stubbed; no production writes.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { GET, HEAD } from "../route";
import { tokenHash } from "../../../../../../payments/src/delivery";
import { GLOBAL } from "../../../../../../payments/src/settings_registry";
import { getSupabaseAdmin } from "../../../../../../payments/src/supabase_admin";

const sentry = vi.hoisted(() => ({ captureMessage: vi.fn(), captureException: vi.fn() }));
vi.mock("@sentry/nextjs", () => sentry);

// The gate is the real sandboxAllowed(): sandbox is allowed only on a non-production runtime (VERCEL_ENV preview or development)
// with the registry flag on. The tests set both, so a regression in the real logic fails them.
function sandboxFlag(on: boolean): void {
  (GLOBAL.payments as { sandbox_checkout_enabled: boolean }).sandbox_checkout_enabled = on;
}

const TOKEN = "A".repeat(43);
const TOKEN_HASH = tokenHash(TOKEN);

// In-memory tables. A test sets the link row's environment (or removes the field) and the fake answers from these rows only.
const db = vi.hoisted(() => ({
  download_events: [] as Array<Record<string, unknown>>,
  products: [] as Array<Record<string, unknown>>,
  selects: [] as string[],
  failLookup: false,
  failProducts: false,
}));
const insertMock = vi.hoisted(() => vi.fn(async (): Promise<{ error: { code: string; message: string } | null }> => ({ error: null })));
const createSignedUrlMock = vi.hoisted(() =>
  vi.fn(async (): Promise<{ data: { signedUrl: string } | null; error: { message: string } | null }> => ({
    data: { signedUrl: "https://storage.example/signed" },
    error: null,
  })),
);

type Row = Record<string, unknown>;
function builder(table: keyof typeof db) {
  const filters: Array<[string, unknown]> = [];
  let columns: string[] | undefined;
  const matching = (): Row[] => (db[table] as Row[]).filter((r) => filters.every(([c, v]) => r[c] === v));
  const q = {
    select(cols: string) {
      columns = cols.split(",").map((c) => c.trim());
      db.selects.push(cols);
      return q;
    },
    eq(col: string, value: unknown) {
      filters.push([col, value]);
      return q;
    },
    async maybeSingle() {
      if (db.failLookup) return { data: null, error: { message: "simulated lookup failure" } };
      if (table === "products" && db.failProducts) return { data: null, error: { code: "XX000", message: "simulated products failure" } };
      const row = matching()[0];
      if (!row) return { data: null, error: null };
      // Projection: only the requested columns come back. A column the row lacks comes back undefined, as Postgres would return NULL.
      const data = columns ? Object.fromEntries(columns.map((c) => [c, row[c]])) : row;
      return { data, error: null };
    },
  };
  return q;
}

const fakeSbAdmin = vi.hoisted(() => ({
  from: (table: string) => {
    if (table === "download_events") return { ...builder("download_events"), insert: insertMock };
    if (table === "products") return builder("products");
    return {};
  },
  storage: { from: () => ({ createSignedUrl: createSignedUrlMock, list: async () => ({ data: [], error: null }) }) },
}));

vi.mock("../../../../../../payments/src/supabase_admin", () => ({
  getSupabaseAdmin: vi.fn(async () => fakeSbAdmin),
}));

const asRequest = (method: string) => new NextRequest(`http://localhost:3000/books/d/${TOKEN}`, { method });
const params = () => ({ params: Promise.resolve({ token: TOKEN }) });

/** Issues the link row. `environment` undefined means the column is absent from the row (NULL in Postgres). */
function issueLink(environment: "sandbox" | "production" | null | undefined) {
  const row: Row = {
    token_hash: TOKEN_HASH,
    event_type: "link_issued",
    sale_id: "sale_link_1",
    product_id: "p1",
    expires_at: new Date(Date.now() + 100_000).toISOString(),
  };
  if (environment !== undefined) row.environment = environment;
  db.download_events = [row];
}

describe("download link environment gate", () => {
  beforeEach(() => {
    insertMock.mockClear();
    createSignedUrlMock.mockClear();
    sentry.captureMessage.mockClear();
    sentry.captureException.mockClear();
    db.failLookup = false;
    db.selects.length = 0;
    db.products = [{ id: "p1", title: "Test", release_path: "books/test.pdf" }];
    vi.stubEnv("VERCEL_ENV", "production");
    // Storage is stubbed: an R2 configuration in the runner must not reach the network from these tests.
    for (const name of ["R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET_NAME", "R2_ENDPOINT"]) vi.stubEnv(name, "");
    sandboxFlag(false);
    sentry.captureMessage.mockClear();
    sentry.captureException.mockClear();
    db.failLookup = false;
    db.failProducts = false;
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    sandboxFlag(false);
  });

  it("production deployment: a sandbox link is 404 Not Found on HEAD", async () => {
    issueLink("sandbox");
    const res = await HEAD(asRequest("HEAD"), params());
    expect(res.status).toBe(404);
  });

  it("production deployment: a sandbox link is 404 Not Found on GET, with no signed URL and no download_completed row", async () => {
    issueLink("sandbox");
    const res = await GET(asRequest("GET"), params());
    expect(res.status).toBe(404);
    expect(createSignedUrlMock).not.toHaveBeenCalled();
    expect(insertMock).not.toHaveBeenCalled();
  });

  it("production deployment: a link with NULL environment is 404 Not Found (fail closed, not served)", async () => {
    issueLink(null);
    const res = await HEAD(asRequest("HEAD"), params());
    expect(res.status).toBe(404);
    expect(createSignedUrlMock).not.toHaveBeenCalled();
  });

  it("production deployment: a link whose environment column is absent from the row is 404 Not Found", async () => {
    issueLink(undefined);
    const res = await HEAD(asRequest("HEAD"), params());
    expect(res.status).toBe(404);
  });

  it("production deployment: a production link is served (HEAD 200)", async () => {
    issueLink("production");
    const res = await HEAD(asRequest("HEAD"), params());
    expect(res.status).toBe(200);
  });

  it("production deployment: a sandbox link is refused even with the sandbox flag on (the runtime is production)", async () => {
    sandboxFlag(true);
    issueLink("sandbox");
    const res = await HEAD(asRequest("HEAD"), params());
    expect(res.status).toBe(404);
  });

  it("preview deployment with the sandbox flag off: a sandbox link is refused (404)", async () => {
    vi.stubEnv("VERCEL_ENV", "preview");
    sandboxFlag(false);
    issueLink("sandbox");
    const res = await HEAD(asRequest("HEAD"), params());
    expect(res.status).toBe(404);
  });

  it("non-production test flow: a sandbox link is served (HEAD 200) where sandbox is allowed", async () => {
    vi.stubEnv("VERCEL_ENV", "preview");
    sandboxFlag(true);
    issueLink("sandbox");
    const res = await HEAD(asRequest("HEAD"), params());
    expect(res.status).toBe(200);
  });

  it("non-production test flow: a sandbox link is served on GET where sandbox is allowed", async () => {
    vi.stubEnv("VERCEL_ENV", "preview");
    sandboxFlag(true);
    issueLink("sandbox");
    const res = await GET(asRequest("GET"), params());
    expect(res.status).toBe(302);
    expect(createSignedUrlMock).toHaveBeenCalled();
  });

  // The gate reads the stored environment, so the lookup must request that column on both methods.
  it.each([["GET"], ["HEAD"]] as const)("%s requests the environment column from download_events", async (method) => {
    issueLink("production");
    if (method === "GET") await GET(asRequest("GET"), params());
    else await HEAD(asRequest("HEAD"), params());
    const linkSelects = db.selects.filter((s) => s.includes("sale_id"));
    expect(linkSelects.length).toBeGreaterThan(0);
    for (const columns of linkSelects) expect(columns).toContain("environment");
  });

  it("production deployment: a refused sandbox link is reported to Sentry on GET with reason download_environment_gated", async () => {
    issueLink("sandbox");
    await GET(asRequest("GET"), params());
    expect(sentry.captureMessage).toHaveBeenCalledTimes(1);
    expect(sentry.captureMessage.mock.calls[0][1]).toMatchObject({ level: "error", tags: { surface: "download_route", reason: "download_environment_gated", link_environment: "sandbox" } });
  });

  it("production deployment: a refused sandbox link probed by HEAD is refused, not sent to Sentry (scanner probes are not reported)", async () => {
    issueLink("sandbox");
    const res = await HEAD(asRequest("HEAD"), params());
    expect(res.status).toBe(404);
    expect(sentry.captureMessage).not.toHaveBeenCalled();
  });

  it("production deployment: a refused NULL-environment link is reported to Sentry on GET as well", async () => {
    issueLink(null);
    const res = await GET(asRequest("GET"), params());
    expect(res.status).toBe(404);
    expect(sentry.captureMessage).toHaveBeenCalledTimes(1);
    expect(sentry.captureMessage.mock.calls[0][1]).toMatchObject({ tags: { reason: "download_environment_gated", link_environment: "null" } });
  });

  it("a served production link is not reported to Sentry", async () => {
    issueLink("production");
    await HEAD(asRequest("HEAD"), params());
    expect(sentry.captureMessage).not.toHaveBeenCalled();
  });

  it("a HEAD lookup failure answers bare 500 and is reported to Sentry with reason download_lookup_failed", async () => {
    db.failLookup = true;
    issueLink("production");
    const res = await HEAD(asRequest("HEAD"), params());
    expect(res.status).toBe(500);
    expect(sentry.captureMessage).toHaveBeenCalledTimes(1);
    expect(sentry.captureMessage.mock.calls[0][1]).toMatchObject({ tags: { reason: "download_lookup_failed", method: "HEAD" } });
    expect(JSON.stringify(sentry.captureMessage.mock.calls)).not.toContain("simulated lookup failure");
  });

  it("a GET lookup failure serves no file and is reported to Sentry with reason download_lookup_failed", async () => {
    db.failLookup = true;
    issueLink("production");
    const res = await GET(asRequest("GET"), params());
    expect(res.status).toBe(500);
    expect(createSignedUrlMock).not.toHaveBeenCalled();
    expect(insertMock).not.toHaveBeenCalled();
    expect(sentry.captureMessage.mock.calls[0][1]).toMatchObject({ tags: { reason: "download_lookup_failed", method: "GET" } });
  });

  it("a NULL-environment link on GET is 404 with no signed URL and no download_completed row", async () => {
    issueLink(null);
    const res = await GET(asRequest("GET"), params());
    expect(res.status).toBe(404);
    expect(createSignedUrlMock).not.toHaveBeenCalled();
    expect(insertMock).not.toHaveBeenCalled();
  });

  it.each([["GET"], ["HEAD"]] as const)("%s: the admin client unavailable answers 500 and is reported to Sentry", async (method) => {
    vi.mocked(getSupabaseAdmin).mockResolvedValueOnce(null);
    issueLink("production");
    const res = method === "GET" ? await GET(asRequest("GET"), params()) : await HEAD(asRequest("HEAD"), params());
    expect(res.status).toBe(500);
    expect(sentry.captureMessage.mock.calls[0][1]).toMatchObject({ tags: { reason: "download_admin_client_unavailable", method } });
  });

  it("GET: a product lookup failure answers 500 and is reported as download_product_lookup_failed", async () => {
    db.failProducts = true;
    issueLink("production");
    const res = await GET(asRequest("GET"), params());
    expect(res.status).toBe(500);
    expect(createSignedUrlMock).not.toHaveBeenCalled();
    expect(sentry.captureMessage.mock.calls[0][1]).toMatchObject({ tags: { reason: "download_product_lookup_failed", method: "GET" } });
  });

  it("GET: a product with no release file is 500 and is reported as download_release_missing", async () => {
    db.products = [];
    issueLink("production");
    const res = await GET(asRequest("GET"), params());
    expect(res.status).toBe(500);
    expect(sentry.captureMessage.mock.calls[0][1]).toMatchObject({ tags: { reason: "download_release_missing", method: "GET" } });
  });

  it.each([["GET"], ["HEAD"]] as const)("%s: a link with no expiry answers 500 and is reported as download_link_missing_expiry", async (method) => {
    issueLink("production");
    db.download_events[0].expires_at = null;
    const res = method === "GET" ? await GET(asRequest("GET"), params()) : await HEAD(asRequest("HEAD"), params());
    expect(res.status).toBe(500);
    expect(sentry.captureMessage.mock.calls[0][1]).toMatchObject({ tags: { reason: "download_link_missing_expiry", method } });
  });

  it("GET: a failed signed URL answers 500, sends no redirect and is reported as download_signed_url_failed", async () => {
    createSignedUrlMock.mockResolvedValueOnce({ data: null, error: { message: "storage down" } });
    issueLink("production");
    const res = await GET(asRequest("GET"), params());
    expect(res.status).toBe(500);
    expect(res.headers.get("location")).toBeNull();
    expect(sentry.captureMessage.mock.calls[0][1]).toMatchObject({ tags: { reason: "download_signed_url_failed", method: "GET" } });
  });

  it("GET: a failed download_completed write answers 500 with no file served, and is reported as download_log_failed", async () => {
    insertMock.mockResolvedValueOnce({ error: { code: "42501", message: "permission denied" } });
    issueLink("production");
    const res = await GET(asRequest("GET"), params());
    expect(res.status).toBe(500);
    expect(res.headers.get("location")).toBeNull();
    expect(sentry.captureMessage.mock.calls[0][1]).toMatchObject({ tags: { reason: "download_log_failed", method: "GET" } });
  });
});
