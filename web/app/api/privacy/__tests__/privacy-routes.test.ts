import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { POST as purgePOST } from "../retention-purge/route";
import { POST as requestPOST } from "../erasure/request/route";
import { POST as confirmPOST } from "../erasure/confirm/route";
import { GLOBAL } from "../../../../../payments/src/settings_registry";
import { RetentionStoreError } from "../../../../../payments/src/retention";
import { hashEmail } from "../../../../../payments/src/provider";
import { ERASURE_COPY, retainedNotice } from "../../../../src/lib/privacy/erasure-copy";

const h = vi.hoisted(() => {
  class FakeSignatureError extends Error {}
  return {
    FakeSignatureError,
    verify: vi.fn(),
    purge: vi.fn(),
    expire: vi.fn(),
    createRequest: vi.fn(),
    confirm: vi.fn(),
    captureException: vi.fn(),
    limit: vi.fn(),
  };
});

vi.mock("@upstash/qstash", () => ({
  Receiver: class {
    verify = h.verify;
  },
  SignatureError: h.FakeSignatureError,
}));

vi.mock("@sentry/nextjs", () => ({ captureException: h.captureException }));

// The limiter needs the Upstash Redis REST credentials; the route tests replace only its check.
vi.mock("../../../../src/lib/privacy/request-limit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../src/lib/privacy/request-limit")>();
  return { ...actual, checkErasureRequestLimit: h.limit };
});

// Only the store-facing functions are replaced; RetentionStoreError and the rest stay real.
vi.mock("../../../../../payments/src/retention", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../../payments/src/retention")>();
  return {
    ...actual,
    purgeExpiredBuyerData: h.purge,
    expireStaleErasureRequests: h.expire,
    createErasureRequest: h.createRequest,
    confirmErasureRequest: h.confirm,
  };
});

const ORIGIN = GLOBAL.site.origin;
const PURGE_URL = `${ORIGIN}/api/privacy/retention-purge`;
const VALID_TOKEN = "A".repeat(43);

function jsonReq(url: string, body: unknown, headers: Record<string, string> = {}): NextRequest {
  return new NextRequest(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  // Erasure requests are closed by default; the request cases open them, and the closed case sets them back.
  GLOBAL.retention.erasure_requests_open = true;
  h.limit.mockReset();
  h.limit.mockResolvedValue({ success: true, retryAfterSeconds: 60 });
  h.verify.mockReset();
  h.purge.mockReset();
  h.expire.mockReset();
  h.createRequest.mockReset();
  h.confirm.mockReset();
});

describe("POST /api/privacy/retention-purge (QStash-scheduled job)", () => {
  const purgeReq = (headers: Record<string, string> = {}) => new NextRequest(PURGE_URL, { method: "POST", headers, body: "{}" });

  it("401 Unauthorized with no signature; nothing is purged", async () => {
    const res = await purgePOST(purgeReq());
    expect(res.status).toBe(401);
    expect(h.verify).not.toHaveBeenCalled();
    expect(h.purge).not.toHaveBeenCalled();
  });

  it("401 Unauthorized when the SDK rejects the signature", async () => {
    h.verify.mockRejectedValueOnce(new h.FakeSignatureError("invalid signature"));
    const res = await purgePOST(purgeReq({ "upstash-signature": "bad" }));
    expect(res.status).toBe(401);
    expect(h.purge).not.toHaveBeenCalled();
  });

  it("500 when verification cannot run (missing signing keys), reported to Sentry", async () => {
    h.verify.mockRejectedValueOnce(new Error("signing keys missing"));
    const res = await purgePOST(purgeReq({ "upstash-signature": "sig" }));
    expect(res.status).toBe(500);
    expect(h.captureException).toHaveBeenCalledTimes(1);
    expect(h.purge).not.toHaveBeenCalled();
  });

  it("verifies against the configured public origin, then runs the purge and reports the counts", async () => {
    h.verify.mockResolvedValueOnce(true);
    h.purge.mockResolvedValueOnce({ contacts_deleted: 2, order_links_cleared: 1 });
    h.expire.mockResolvedValueOnce(3);

    const res = await purgePOST(purgeReq({ "upstash-signature": "sig" }));

    expect(h.verify).toHaveBeenCalledWith({ signature: "sig", body: "{}", url: PURGE_URL });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ ok: true, contacts_deleted: 2, order_links_cleared: 1, erasure_requests_expired: 3 });
  });

  it("500 when the store fails, so QStash retries; reported to Sentry", async () => {
    h.verify.mockResolvedValueOnce(true);
    h.purge.mockRejectedValueOnce(new RetentionStoreError("retention: sale_contacts purge failed: down"));
    const res = await purgePOST(purgeReq({ "upstash-signature": "sig" }));
    expect(res.status).toBe(500);
    expect(h.captureException).toHaveBeenCalledTimes(1);
  });
});

describe("POST /api/privacy/erasure/request", () => {
  it("503 Service Unavailable while requests are closed: nothing is recorded", async () => {
    GLOBAL.retention.erasure_requests_open = false;
    const res = await requestPOST(jsonReq(`${ORIGIN}/api/privacy/erasure/request`, { email: "buyer@example.com" }));
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe(String(GLOBAL.retention.unavailable_retry_after_seconds));
    await expect(res.json()).resolves.toMatchObject({ message: ERASURE_COPY.requestsClosed, copy_status: "draft: counsel review required" });
    expect(h.createRequest).not.toHaveBeenCalled();
    expect(h.limit).not.toHaveBeenCalled();
  });

  it("429 Too Many Requests with Retry-After when the client is over the limit: nothing is recorded", async () => {
    h.limit.mockResolvedValueOnce({ success: false, retryAfterSeconds: 42 });
    const res = await requestPOST(jsonReq(`${ORIGIN}/api/privacy/erasure/request`, { email: "buyer@example.com" }));
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("42");
    expect(h.createRequest).not.toHaveBeenCalled();
  });

  it("503 Service Unavailable when the limiter cannot run (Redis down), reported to Sentry, nothing recorded", async () => {
    h.limit.mockRejectedValueOnce(new Error("redis unreachable"));
    const res = await requestPOST(jsonReq(`${ORIGIN}/api/privacy/erasure/request`, { email: "buyer@example.com" }));
    expect(res.status).toBe(503);
    expect(h.captureException).toHaveBeenCalledTimes(1);
    expect(h.createRequest).not.toHaveBeenCalled();
  });

  it("400 Bad Request for malformed JSON", async () => {
    const res = await requestPOST(jsonReq(`${ORIGIN}/api/privacy/erasure/request`, "not json"));
    expect(res.status).toBe(400);
    expect(h.createRequest).not.toHaveBeenCalled();
  });

  it("400 Bad Request for an invalid email", async () => {
    const res = await requestPOST(jsonReq(`${ORIGIN}/api/privacy/erasure/request`, { email: "not-an-email" }));
    expect(res.status).toBe(400);
    expect(h.createRequest).not.toHaveBeenCalled();
  });

  it("202 Accepted: stores the normalised email hash and a token hash, and never returns the token", async () => {
    h.createRequest.mockResolvedValueOnce(undefined);

    const res = await requestPOST(jsonReq(`${ORIGIN}/api/privacy/erasure/request`, { email: " Buyer@Example.COM " }));

    expect(res.status).toBe(202);
    const [emailHash, tokenHash] = h.createRequest.mock.calls[0] as [string, string];
    expect(emailHash).toBe(hashEmail("buyer@example.com"));
    expect(tokenHash).toMatch(/^[0-9a-f]{64}$/);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({ ok: true, message: ERASURE_COPY.requestAccepted });
  });

  it("503 Service Unavailable with Retry-After when the store is down, reported to Sentry", async () => {
    h.createRequest.mockRejectedValueOnce(new RetentionStoreError("retention: erasure request insert failed: down"));
    const res = await requestPOST(jsonReq(`${ORIGIN}/api/privacy/erasure/request`, { email: "buyer@example.com" }));
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe(String(GLOBAL.retention.unavailable_retry_after_seconds));
    expect(h.captureException).toHaveBeenCalledTimes(1);
  });
});

describe("POST /api/privacy/erasure/confirm", () => {
  it("400 Bad Request for a token of the wrong shape", async () => {
    const res = await confirmPOST(jsonReq(`${ORIGIN}/api/privacy/erasure/confirm`, { token: "short" }));
    expect(res.status).toBe(400);
    expect(h.confirm).not.toHaveBeenCalled();
  });

  it("404 Not Found for an unknown token, with the draft-status copy", async () => {
    h.confirm.mockResolvedValueOnce({ kind: "not_found" });
    const res = await confirmPOST(jsonReq(`${ORIGIN}/api/privacy/erasure/confirm`, { token: VALID_TOKEN }));
    expect(res.status).toBe(404);
    await expect(res.json()).resolves.toMatchObject({ message: ERASURE_COPY.linkInvalid, copy_status: "draft: counsel review required" });
  });

  it("410 Gone for an expired link", async () => {
    h.confirm.mockResolvedValueOnce({ kind: "expired" });
    const res = await confirmPOST(jsonReq(`${ORIGIN}/api/privacy/erasure/confirm`, { token: VALID_TOKEN }));
    expect(res.status).toBe(410);
    await expect(res.json()).resolves.toMatchObject({ message: ERASURE_COPY.linkExpired });
  });

  it("200 with the erased message when nothing is held", async () => {
    h.confirm.mockResolvedValueOnce({ kind: "completed", result: { erased_sales: 2, retained: [] } });
    const res = await confirmPOST(jsonReq(`${ORIGIN}/api/privacy/erasure/confirm`, { token: VALID_TOKEN }));
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ ok: true, erased_sales: 2, message: ERASURE_COPY.erased, retained: [] });
  });

  it("200 with the kept records: the reason and the removal date shown in Cairo time, never an ISO or UTC stamp", async () => {
    const until = "2030-01-02T00:00:00.000Z";
    h.confirm.mockResolvedValueOnce({
      kind: "completed",
      result: { erased_sales: 0, retained: [{ reason: "refund_or_adjustment_on_record", until }] },
    });
    const res = await confirmPOST(jsonReq(`${ORIGIN}/api/privacy/erasure/confirm`, { token: VALID_TOKEN }));
    const body = (await res.json()) as { message: string; retained: Array<{ reason: string; notice: string }> };
    expect(body.message).toBe(ERASURE_COPY.partlyRetained);
    expect(body.retained[0]?.reason).toBe("refund_or_adjustment_on_record");
    expect(body.retained[0]?.notice).toContain("2030");
    expect(body.retained[0]?.notice).toContain("02:00");
    expect(body.retained[0]?.notice).not.toContain("00:00");
    expect(body.retained[0]?.notice).not.toContain("UTC");
    expect(body.retained[0]?.notice).not.toContain("2030-01-02T00");
  });

  it("503 Service Unavailable with Retry-After when the store is down, reported to Sentry", async () => {
    h.confirm.mockRejectedValueOnce(new RetentionStoreError("retention: contact erasure failed: down"));
    const res = await confirmPOST(jsonReq(`${ORIGIN}/api/privacy/erasure/confirm`, { token: VALID_TOKEN }));
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe(String(GLOBAL.retention.unavailable_retry_after_seconds));
    expect(h.captureException).toHaveBeenCalledTimes(1);
  });

  it("the notice helper formats in the configured display zone", () => {
    expect(retainedNotice("refund_or_adjustment_on_record", "2030-01-02T00:00:00.000Z", "Africa/Cairo")).toContain("02:00");
  });
});
