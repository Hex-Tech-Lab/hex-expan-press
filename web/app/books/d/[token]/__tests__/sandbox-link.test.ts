// A sandbox sale's download link is a test artefact. It is served only where sandbox checkout is allowed (the same
// sandboxAllowed() gate the checkout uses). Where it is not, the link is refused as 404 Not Found, and a GET writes no
// download_completed row. A production link is unaffected by the gate. Supabase and storage are stubbed; no network.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { GET, HEAD } from "../route";

const gate = vi.hoisted(() => ({ allowed: false }));
vi.mock("../../../../api/billing/checkout/checkout-helpers", () => ({
  sandboxAllowed: () => gate.allowed,
}));

const linkState = vi.hoisted(() => ({ environment: "sandbox" as string | null }));
const insertMock = vi.hoisted(() => vi.fn(async () => ({ error: null })));
const createSignedUrlMock = vi.hoisted(() => vi.fn(async () => ({ data: { signedUrl: "https://storage.example/signed" }, error: null })));

const fakeSbAdmin = vi.hoisted(() => ({
  from: (table: string) => {
    if (table === "download_events") {
      return {
        select: () => ({
          eq: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: {
                  sale_id: "sale_sb_1",
                  product_id: "p1",
                  expires_at: new Date(Date.now() + 100_000).toISOString(),
                  environment: linkState.environment,
                },
                error: null,
              }),
            }),
          }),
        }),
        insert: insertMock,
      };
    }
    if (table === "products") {
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: { id: "p1", title: "Test", release_path: "books/test.pdf" }, error: null }),
          }),
        }),
      };
    }
    return {};
  },
  storage: { from: () => ({ createSignedUrl: createSignedUrlMock, list: async () => ({ data: [], error: null }) }) },
}));

vi.mock("../../../../../../payments/src/supabase_admin", () => ({
  getSupabaseAdmin: vi.fn(async () => fakeSbAdmin),
}));

const TOKEN = "A".repeat(43);
const asRequest = (method: string) => new NextRequest(`http://localhost:3000/books/d/${TOKEN}`, { method });
const params = () => ({ params: Promise.resolve({ token: TOKEN }) });

describe("sandbox-flagged download link: served only where sandbox checkout is allowed", () => {
  beforeEach(() => {
    insertMock.mockClear();
    createSignedUrlMock.mockClear();
    linkState.environment = "sandbox";
  });

  it("HEAD on a sandbox link is 404 Not Found where sandbox is not allowed (production deployment)", async () => {
    gate.allowed = false;
    const res = await HEAD(asRequest("HEAD"), params());
    expect(res.status).toBe(404);
  });

  it("HEAD on a sandbox link is 200 where sandbox is allowed (non-production test flow)", async () => {
    gate.allowed = true;
    const res = await HEAD(asRequest("HEAD"), params());
    expect(res.status).toBe(200);
  });

  it("GET on a sandbox link is refused as 404 Not Found and writes no download_completed row where sandbox is not allowed", async () => {
    gate.allowed = false;
    const res = await GET(asRequest("GET"), params());
    expect(res.status).toBe(404);
    expect(createSignedUrlMock).not.toHaveBeenCalled();
    expect(insertMock).not.toHaveBeenCalled();
  });

  it("a production link is not affected by the sandbox gate", async () => {
    gate.allowed = false;
    linkState.environment = "production";
    const res = await HEAD(asRequest("HEAD"), params());
    expect(res.status).toBe(200);
  });

  it("a legacy link with no environment recorded is not affected by the sandbox gate", async () => {
    gate.allowed = false;
    linkState.environment = null;
    const res = await HEAD(asRequest("HEAD"), params());
    expect(res.status).toBe(200);
  });
});
