import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const h = vi.hoisted(() => {
  class FakeSignatureError extends Error {}
  return {
    FakeSignatureError,
    verify: vi.fn(),
    purge: vi.fn(),
    captureException: vi.fn(),
    captureEnabled: true,
  };
});

vi.mock("@upstash/qstash", () => ({
  Receiver: class {
    verify = h.verify;
  },
  SignatureError: h.FakeSignatureError,
}));

vi.mock("@sentry/nextjs", () => ({ captureException: h.captureException }));

vi.mock("../../../../../payments/src/settings_registry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../../payments/src/settings_registry")>();
  return { ...actual, saleContactsCaptureOn: () => h.captureEnabled };
});

vi.mock("../../../../../payments/src/retention", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../../payments/src/retention")>();
  return { ...actual, purgeExpiredBuyerData: h.purge };
});

import { POST } from "../retention-purge/route";
import { GLOBAL } from "../../../../../payments/src/settings_registry";
import { RetentionStoreError } from "../../../../../payments/src/retention";

const PURGE_URL = `${GLOBAL.delivery.download_origin}${GLOBAL.retention.purge_path}`;
const purgeReq = (headers: Record<string, string> = {}) =>
  new NextRequest(PURGE_URL, { method: "POST", headers, body: "{}" });

beforeEach(() => {
  vi.clearAllMocks();
  h.captureEnabled = true;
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

  it("200 deletes expired rows even when capture is off", async () => {
    h.captureEnabled = false;
    h.verify.mockResolvedValueOnce(true);
    h.purge.mockResolvedValueOnce({ contacts_deleted: 4 });
    const res = await POST(purgeReq({ "upstash-signature": "sig" }));
    expect(res.status).toBe(200);
    expect(h.purge).toHaveBeenCalledTimes(1);
    await expect(res.json()).resolves.toEqual({ ok: true, contacts_deleted: 4 });
  });

  it.each(["PGRST202", "42883", "42P01"])(
    "200 skipped when capture is off and purge function is missing (%s)",
    async (code) => {
      h.captureEnabled = false;
      h.verify.mockResolvedValueOnce(true);
      h.purge.mockRejectedValueOnce(
        new RetentionStoreError(`retention: purge_expired_sale_contacts failed (${code})`, { code }),
      );
      const res = await POST(purgeReq({ "upstash-signature": "sig" }));
      expect(res.status).toBe(200);
      expect(h.purge).toHaveBeenCalledTimes(1);
      expect(h.captureException).not.toHaveBeenCalled();
      await expect(res.json()).resolves.toEqual({
        ok: true,
        skipped: true,
        reason: "purge_function_missing_capture_disabled",
        contacts_deleted: 0,
      });
    },
  );

  it.each(["PGRST202", "42883", "42P01"])(
    "500 and reported to Sentry when capture is on and purge function is missing (%s)",
    async (code) => {
      h.captureEnabled = true;
      h.verify.mockResolvedValueOnce(true);
      h.purge.mockRejectedValueOnce(
        new RetentionStoreError(`retention: purge_expired_sale_contacts failed (${code})`, { code }),
      );
      const res = await POST(purgeReq({ "upstash-signature": "sig" }));
      expect(res.status).toBe(500);
      expect(h.captureException).toHaveBeenCalledTimes(1);
    },
  );

  it("500 and reported to Sentry when capture is off and purge fails for another code", async () => {
    h.captureEnabled = false;
    h.verify.mockResolvedValueOnce(true);
    h.purge.mockRejectedValueOnce(
      new RetentionStoreError("retention: purge_expired_sale_contacts failed (08006)", { code: "08006" }),
    );
    const res = await POST(purgeReq({ "upstash-signature": "sig" }));
    expect(res.status).toBe(500);
    expect(h.captureException).toHaveBeenCalledTimes(1);
  });

  it("500 and not skipped when error message mentions a missing code without typed code field", async () => {
    h.captureEnabled = false;
    h.verify.mockResolvedValueOnce(true);
    h.purge.mockRejectedValueOnce(
      new RetentionStoreError("retention: purge_expired_sale_contacts failed (PGRST202)"),
    );
    const res = await POST(purgeReq({ "upstash-signature": "sig" }));
    expect(res.status).toBe(500);
    expect(h.captureException).toHaveBeenCalledTimes(1);
  });

  it("200 with contacts_deleted after verifying against the registry origin and path", async () => {
    h.verify.mockResolvedValueOnce(true);
    h.purge.mockResolvedValueOnce({ contacts_deleted: 2 });
    const res = await POST(purgeReq({ "upstash-signature": "sig" }));
    expect(h.verify).toHaveBeenCalledWith({ signature: "sig", body: "{}", url: PURGE_URL });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ ok: true, contacts_deleted: 2 });
  });

  it("500 retryable on store failure, reports to Sentry, and emits no email address", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    h.verify.mockResolvedValueOnce(true);
    h.purge.mockRejectedValueOnce(new RetentionStoreError("store down"));

    const res = await POST(purgeReq({ "upstash-signature": "sig" }));
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).not.toContain("@");
    expect(h.captureException).toHaveBeenCalledTimes(1);
    expect(errSpy.mock.calls.flat().join(" ")).not.toContain("@");
  });
});
