import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const h = vi.hoisted(() => {
  class FakeSignatureError extends Error {}
  return {
    FakeSignatureError,
    verify: vi.fn(),
    receiverConfig: vi.fn(),
    purge: vi.fn(),
    copies: vi.fn(),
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
vi.mock("@sentry/node", () => ({ captureException: h.captureException }));

vi.mock("../../../../../payments/src/retention", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../../payments/src/retention")>();
  return { ...actual, purgeExpiredBuyerData: h.purge };
});

vi.mock("../../../../../src/use_cases/billing/clean_up_buyer_copies", () => ({ cleanUpBuyerCopies: h.copies }));
vi.mock("../../../../../payments/src/refund_booking", () => ({ bookMissedRefunds: h.refunds }));

import { maxDuration, POST } from "../retention-purge/route";
import { retentionPurgeUrl } from "../../../../../payments/src/settings_registry";
import { RetentionStoreError } from "../../../../../payments/src/retention";

const PURGE_URL = retentionPurgeUrl();
const purgeReq = (headers: Record<string, string> = {}) =>
  new NextRequest(PURGE_URL, { method: "POST", headers, body: "{}" });

beforeEach(() => {
  vi.clearAllMocks();
  h.refunds.mockResolvedValue({ marks_checked: 0, refunds_booked: 0 });
  h.copies.mockResolvedValue({ copies_closed: 0 });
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
    h.copies.mockResolvedValueOnce({ copies_closed: 1 });
    const before = Date.now();
    const res = await POST(purgeReq({ "upstash-signature": "sig" }));
    // The purge counts back from now. A later time would delete contacts too early.
    const at = (h.purge.mock.calls[0]?.[0] as Date).getTime();
    expect(at).toBeGreaterThanOrEqual(before);
    expect(at).toBeLessThanOrEqual(Date.now());
    expect(h.verify).toHaveBeenCalledWith({ signature: "sig", body: "{}", url: PURGE_URL });
    expect(h.receiverConfig).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ devMode: false }));
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ ok: true, contacts_deleted: 2, marks_checked: 0, refunds_booked: 0, copies_closed: 1 });
    // One time for both, so that a contact deleted now counts for its copy.
    expect(h.copies).toHaveBeenCalledExactlyOnceWith(h.purge.mock.calls[0]?.[0], expect.any(Number));
    // The end of the job counts from its start and not from the end of the purge, and stays under the limit of the route.
    const endBy = h.copies.mock.calls[0]?.[1] as number;
    expect(endBy).toBeGreaterThanOrEqual(before + 290_000);
    expect(endBy).toBeLessThan(at + maxDuration * 1000);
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

  it("the refund check and the clean-up of copies wait for the purge", async () => {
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
    h.copies.mockImplementationOnce(async () => {
      expect(purged).toBe(true);
      return { copies_closed: 0 };
    });
    expect((await POST(purgeReq({ "upstash-signature": "sig" }))).status).toBe(200);
    expect(h.refunds).toHaveBeenCalledTimes(1);
    expect(h.copies).toHaveBeenCalledTimes(1);
  });

  it("the other steps also run when the report of the first fault throws", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    h.verify.mockResolvedValueOnce(true);
    h.purge.mockRejectedValueOnce(new RetentionStoreError("down"));
    h.captureException.mockImplementationOnce(() => {
      throw new Error("sentry down");
    });
    expect((await POST(purgeReq({ "upstash-signature": "sig" }))).status).toBe(500);
    expect(h.refunds).toHaveBeenCalledTimes(1);
    expect(h.copies).toHaveBeenCalledTimes(1);
  });

  it("the other steps also run when the purge fails, and the job still answers 500", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    h.verify.mockResolvedValueOnce(true);
    h.purge.mockRejectedValueOnce(new RetentionStoreError("down"));
    h.refunds.mockResolvedValueOnce({ marks_checked: 3, refunds_booked: 1 });
    const res = await POST(purgeReq({ "upstash-signature": "sig" }));
    expect(res.status).toBe(500);
    await expect(res.json()).resolves.toEqual({ ok: false, error: "Internal Server Error", marks_checked: 3, refunds_booked: 1, copies_closed: 0 });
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

  it("500 retryable when the check of the copies fails, and says that the contacts were deleted", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    h.verify.mockResolvedValueOnce(true);
    h.purge.mockResolvedValueOnce({ contacts_deleted: 2 });
    const fault = new Error("buyer copies: 1 of 1 files could not be deleted");
    h.copies.mockRejectedValueOnce(fault);
    const res = await POST(purgeReq({ "upstash-signature": "sig" }));
    expect(res.status).toBe(500);
    await expect(res.json()).resolves.toEqual({ ok: false, error: "Internal Server Error", contacts_deleted: 2, marks_checked: 0, refunds_booked: 0 });
    expect(h.captureException).toHaveBeenCalledExactlyOnceWith(fault, { tags: { surface: "privacy", reason: "buyer_copies_check_failed" } });
  });
});
