import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ verify: vi.fn(), run: vi.fn(), report: vi.fn(), SignatureError: class SignatureError extends Error {} }));
vi.mock("@upstash/qstash", () => ({ Receiver: class { verify = h.verify; }, SignatureError: h.SignatureError, Client: class {} }));
vi.mock("../../../../../../src/use_cases/billing/run_mark_copy_job", () => ({ runMarkCopyJob: h.run }));
vi.mock("../../../../../../payments/src/fault_reporter", async (original) => ({ ...(await original<object>()), reportPaymentFault: h.report }));
vi.mock("../../../../../../src/infrastructure/fault_reporter", () => ({ reportPaymentFault: h.report }));

import { GLOBAL, markCopyUrl } from "../../../../../../payments/src/settings_registry";
import { WebhookInFlightError } from "../../../../../../payments/src/webhook_core";
import { MarkCopyStoppedError } from "../../../../../../src/use_cases/billing/mark_buyer_copy";
import { POST } from "../route";

const JOB = { provider: "whop", saleId: "pay_1", productAlias: "prod_1" };
const call = (body: string, headers: Record<string, string> = {}) =>
  POST(new NextRequest(markCopyUrl(), { method: "POST", body, headers: { "upstash-signature": "s", ...headers } }));

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.verify.mockResolvedValue(true);
  h.run.mockResolvedValue("done");
});
afterEach(() => vi.restoreAllMocks());

describe("POST /api/billing/mark-copy", () => {
  it("runs the job of a signed call, checked against the address it was sent to", async () => {
    const res = await call(JSON.stringify(JOB));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, outcome: "done" });
    expect(h.verify).toHaveBeenCalledWith({ signature: "s", body: JSON.stringify(JOB), url: markCopyUrl() });
    expect(h.run).toHaveBeenCalledExactlyOnceWith(JOB, { tries: 1, lastTry: false });
  });

  it("does nothing without a signature, or with a forged one", async () => {
    const bare = await POST(new NextRequest(markCopyUrl(), { method: "POST", body: JSON.stringify(JOB) }));
    h.verify.mockRejectedValue(new h.SignatureError("no"));
    const forged = await call(JSON.stringify(JOB));
    expect([bare.status, forged.status]).toEqual([401, 401]);
    expect(h.run).not.toHaveBeenCalled();
    expect(h.report).not.toHaveBeenCalled();
  });

  it("answers 500 and reports when the signature cannot be checked", async () => {
    h.verify.mockRejectedValue(new Error("no signing key"));
    expect((await call(JSON.stringify(JOB))).status).toBe(500);
    expect(h.report).toHaveBeenCalledOnce();
    expect(h.run).not.toHaveBeenCalled();
  });

  it.each(["not json", "{}", JSON.stringify({ ...JOB, saleId: "" }), "null"])("stops and reports a body that names no sale: %s", async (body) => {
    const res = await call(body);
    expect([res.status, res.headers.get("Upstash-NonRetryable-Error")]).toEqual([489, "true"]);
    expect(h.report).toHaveBeenCalledOnce();
    expect(h.run).not.toHaveBeenCalled();
  });

  it("stops, and reports once as an error, when another try cannot help", async () => {
    h.run.mockRejectedValue(new MarkCopyStoppedError("wrong_sha", "the file is not the approved one"));
    const res = await call(JSON.stringify(JOB));
    expect([res.status, res.headers.get("Upstash-NonRetryable-Error")]).toEqual([489, "true"]);
    expect(h.report).toHaveBeenCalledExactlyOnceWith(expect.any(MarkCopyStoppedError), expect.objectContaining({ level: "error", tags: { path: "wrong_sha", provider: "whop" } }));
  });

  it("asks for another try after any other fault, and reports it", async () => {
    h.run.mockRejectedValue(new Error("store is down"));
    const res = await call(JSON.stringify(JOB));
    expect([res.status, res.headers.get("Upstash-NonRetryable-Error")]).toEqual([503, null]);
    expect(h.report).toHaveBeenCalledExactlyOnceWith(expect.any(Error), expect.objectContaining({ level: "warning" }));
  });

  it("asks for another try while a second run holds the lock, and reports nothing", async () => {
    h.run.mockRejectedValue(new WebhookInFlightError("k"));
    expect((await call(JSON.stringify(JOB))).status).toBe(503);
    expect(h.report).not.toHaveBeenCalled();
  });

  it.each([["a held lock", () => new WebhookInFlightError("k")], ["a site that is not set up", () => new Error("BUYER_MARK_KEY is missing")]])("reports %s on the last try as an error", async (_name, fault) => {
    h.run.mockRejectedValue(fault());
    expect((await call(JSON.stringify(JOB), { "upstash-retried": String(GLOBAL.watermark.job_retries) })).status).toBe(503);
    expect(h.report).toHaveBeenCalledExactlyOnceWith(expect.any(Error), expect.objectContaining({ level: "error", tags: { path: "last_try_failed", provider: "whop" } }));
  });

  it("knows its last try from the count QStash sends", async () => {
    const last = GLOBAL.watermark.job_retries;
    for (const retried of [last - 1, last]) await call(JSON.stringify(JOB), { "upstash-retried": String(retried) });
    expect(h.run.mock.calls.map(([, run]) => run)).toEqual([{ tries: last, lastTry: false }, { tries: last + 1, lastTry: true }]);
  });

  it.each(["", "x", "-1", "1.5", "1e3", "NaN"])("counts from the start when QStash sends no whole number: %j", async (retried) => {
    await call(JSON.stringify(JOB), { "upstash-retried": retried });
    expect(h.run).toHaveBeenCalledExactlyOnceWith(JOB, { tries: 1, lastTry: false });
  });
});
