import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const h = vi.hoisted(() => {
  class FakeSignatureError extends Error {}
  return {
    FakeSignatureError,
    verify: vi.fn(),
    receiverConfig: vi.fn(),
    purge: vi.fn(),
    refunds: vi.fn(),
    captureException: vi.fn(),
  };
});

vi.mock("@upstash/qstash", () => ({
  Receiver: class {
    verify = h.verify;
    constructor(config: unknown) {
      h.receiverConfig(config);
    }
  },
  SignatureError: h.FakeSignatureError,
}));

vi.mock("@sentry/nextjs", () => ({ captureException: h.captureException }));

vi.mock("../../../../../payments/src/retention", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../../payments/src/retention")>();
  return { ...actual, purgeExpiredBuyerData: h.purge };
});

vi.mock("../../../../../payments/src/refund_booking", () => ({ bookMissedRefunds: h.refunds }));

import { POST } from "../retention-purge/route";
import { retentionPurgeUrl } from "../../../../../payments/src/settings_registry";
import { RetentionStoreError } from "../../../../../payments/src/retention";

const PURGE_URL = retentionPurgeUrl();
const purgeReq = (headers: Record<string, string> = {}) =>
  new NextRequest(PURGE_URL, { method: "POST", headers, body: "{}" });

beforeEach(() => {
  vi.clearAllMocks();
  h.refunds.mockResolvedValue({ marks_checked: 0, refunds_booked: 0 });
});

describe("POST /api/privacy/retention-purge", () => {
  it("401 Unauthorized when signature header is missing; nothing is purged", async () => {
    const res = await POST(purgeReq());
    expect(res.status).toBe(401);
    expect(h.verify).not.toHaveBeenCalled();
    expect(h.purge).not.toHaveBeenCalled();
  });

  it("401 Unauthorized when QStash SDK rejects the signature", async () => {
    h.verify.mockRejectedValueOnce(new h.FakeSignatureError("bad signature"));
    const res = await POST(purgeReq({ "upstash-signature": "bad" }));
    expect(res.status).toBe(401);
    expect(h.purge).not.toHaveBeenCalled();
  });

  it("500 when verification cannot run (e.g. missing signing keys), reported to Sentry", async () => {
    h.verify.mockRejectedValueOnce(new Error("signing keys missing"));
    const res = await POST(purgeReq({ "upstash-signature": "sig" }));
    expect(res.status).toBe(500);
    expect(h.captureException).toHaveBeenCalledTimes(1);
    expect(h.purge).not.toHaveBeenCalled();
  });

  it("200 with contacts_deleted after verifying against the registry origin and path", async () => {
    h.verify.mockResolvedValueOnce(true);
    h.purge.mockResolvedValueOnce({ contacts_deleted: 2 });
    const before = Date.now();
    const res = await POST(purgeReq({ "upstash-signature": "sig" }));
    // The purge counts back from now. A later time would delete contacts too early.
    const at = (h.purge.mock.calls[0]?.[0] as Date).getTime();
    expect(at).toBeGreaterThanOrEqual(before);
    expect(at).toBeLessThanOrEqual(Date.now());
    expect(h.verify).toHaveBeenCalledWith({ signature: "sig", body: "{}", url: PURGE_URL });
    expect(h.receiverConfig).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ devMode: false }));
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ ok: true, contacts_deleted: 2, marks_checked: 0, refunds_booked: 0 });
  });

  it("500 when the refund check fails, after the purge, so the scheduler runs the job again", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    h.verify.mockResolvedValueOnce(true);
    h.purge.mockResolvedValueOnce({ contacts_deleted: 2 });
    h.refunds.mockRejectedValueOnce(new Error("refund check: 1 of 3"));
    const res = await POST(purgeReq({ "upstash-signature": "sig" }));
    expect(res.status).toBe(500);
    await expect(res.json()).resolves.toMatchObject({ ok: false, contacts_deleted: 2 });
    expect(h.captureException).toHaveBeenCalledExactlyOnceWith(expect.any(Error), { tags: { surface: "ledger", reason: "refund_check_failed" } });
  });

  it("the refund check waits for the purge, so that it copies no buyer hash the purge is clearing", async () => {
    h.verify.mockResolvedValueOnce(true);
    let purged = false;
    h.purge.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      purged = true;
      return { contacts_deleted: 0 };
    });
    h.refunds.mockImplementationOnce(async () => {
      expect(purged).toBe(true);
      return { marks_checked: 0, refunds_booked: 0 };
    });
    expect((await POST(purgeReq({ "upstash-signature": "sig" }))).status).toBe(200);
    expect(h.refunds).toHaveBeenCalledTimes(1);
  });

  it("the refund check also runs when the report of the first fault throws", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    h.verify.mockResolvedValueOnce(true);
    h.purge.mockRejectedValueOnce(new RetentionStoreError("down"));
    h.captureException.mockImplementationOnce(() => {
      throw new Error("sentry down");
    });
    expect((await POST(purgeReq({ "upstash-signature": "sig" }))).status).toBe(500);
    expect(h.refunds).toHaveBeenCalledTimes(1);
  });

  it("the refund check also runs when the purge fails, and the job still answers 500", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    h.verify.mockResolvedValueOnce(true);
    h.purge.mockRejectedValueOnce(new RetentionStoreError("down"));
    h.refunds.mockResolvedValueOnce({ marks_checked: 3, refunds_booked: 1 });
    const res = await POST(purgeReq({ "upstash-signature": "sig" }));
    expect(res.status).toBe(500);
    await expect(res.json()).resolves.toEqual({ ok: false, error: "Internal Server Error", marks_checked: 3, refunds_booked: 1 });
    expect(h.captureException).toHaveBeenCalledTimes(1);
  });

  it("500 retryable on store failure, reports to Sentry, and emits no email address", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    h.verify.mockResolvedValueOnce(true);
    h.purge.mockRejectedValueOnce(new RetentionStoreError("retention: purge_expired_sale_contacts failed for a@example.test (PGRST202)", { code: "PGRST202" }));

    const res = await POST(purgeReq({ "upstash-signature": "sig" }));
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).not.toContain("@");
    expect(h.captureException).toHaveBeenCalledTimes(1);
    expect(errSpy.mock.calls.flat().join(" ")).not.toContain("@");
  });
});
