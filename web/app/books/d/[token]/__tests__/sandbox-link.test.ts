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
}));
const insertMock = vi.hoisted(() => vi.fn(async () => ({ error: null })));
const createSignedUrlMock = vi.hoisted(() => vi.fn(async () => ({ data: { signedUrl: "https://storage.example/signed" }, error: null })));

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
    sandboxFlag(false);
    sentry.captureMessage.mockClear();
    sentry.captureException.mockClear();
    db.failLookup = false;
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

  it("production deployment: a refused sandbox link is reported to Sentry with reason download_environment_gated (HEAD)", async () => {
    issueLink("sandbox");
    await HEAD(asRequest("HEAD"), params());
    expect(sentry.captureMessage).toHaveBeenCalledTimes(1);
    expect(sentry.captureMessage.mock.calls[0][1]).toMatchObject({ level: "error", tags: { surface: "download_route", reason: "download_environment_gated", environment: "sandbox" } });
  });

  it("production deployment: a refused NULL-environment link is reported to Sentry on GET as well", async () => {
    issueLink(null);
    const res = await GET(asRequest("GET"), params());
    expect(res.status).toBe(404);
    expect(sentry.captureMessage).toHaveBeenCalledTimes(1);
    expect(sentry.captureMessage.mock.calls[0][1]).toMatchObject({ tags: { reason: "download_environment_gated", environment: "null" } });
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
});
