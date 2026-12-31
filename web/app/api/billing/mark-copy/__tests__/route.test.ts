import { readFileSync } from "node:fs";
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
import { DeliveryPendingError } from "../../../../../../payments/src/delivery_errors";
import { POST } from "../route";

const JOB = { provider: "whop", saleId: "pay_1", productAlias: "prod_1" };
/** Not the setting: the job keeps the number it was queued with. */
const QUEUED = { ...JOB, retries: GLOBAL.watermark.job_retries + 2 };
const call = (body: string, headers: Record<string, string> = {}) =>
  POST(new NextRequest(markCopyUrl(), { method: "POST", body, headers: { "upstash-signature": "s", ...headers } }));

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.verify.mockResolvedValue(true);
  h.run.mockResolvedValue("done");
});
afterEach(() => vi.restoreAllMocks());

/** The rows of the model that end in the route. The others are run in payments/test/mark_buyer_copy.pairwise.test.ts. */
const REFUSED = readFileSync(new URL("../../../../../../docs/testing/pairwise/buyer_mark_job.rows.tsv", import.meta.url), "utf8")
  .trim().split(/\r?\n/).slice(1).map((line) => line.split("\t").slice(0, 2)).filter(([signature, body]) => signature !== "valid" || body !== "ok");
const BODIES: Record<string, string> = {
  ok: JSON.stringify(QUEUED),
  not_json: "not json",
  no_sale_id: JSON.stringify({ ...QUEUED, saleId: "" }),
  no_retries: JSON.stringify(JOB),
  too_large: " ".repeat(GLOBAL.server.max_body_bytes + 1),
};

describe("a request the route refuses, every such row of buyer_mark_job.model.txt", () => {
  it("the model has some", () => expect(REFUSED.length).toBeGreaterThan(5));

  it.each(REFUSED)("signature %s, body %s", async (signature, body) => {
    if (signature === "forged") h.verify.mockRejectedValue(new h.SignatureError("no"));
    const headers: Record<string, string> = signature === "missing" ? {} : { "upstash-signature": "s" };
    const res = await POST(new NextRequest(markCopyUrl(), { method: "POST", body: BODIES[body], headers }));
    expect(res.status).toBe(signature === "missing" ? 401 : body === "too_large" ? 413 : signature === "forged" ? 401 : 489);
    // Only a signed job that is no job is a fault of this system. Anybody can send the others.
    expect(h.report).toHaveBeenCalledTimes(Number(res.status === 489));
    expect(h.run).not.toHaveBeenCalled();
  });
});

describe("POST /api/billing/mark-copy", () => {
  it("runs the job of a signed call, checked against the address it was sent to", async () => {
    const res = await call(JSON.stringify(QUEUED));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, outcome: "done" });
    expect(h.verify).toHaveBeenCalledWith({ signature: "s", body: JSON.stringify(QUEUED), url: markCopyUrl() });
    expect(h.run).toHaveBeenCalledExactlyOnceWith(JOB, { tries: 1, lastTry: false });
  });

  it("does nothing without a signature, or with a forged one", async () => {
    const bare = await POST(new NextRequest(markCopyUrl(), { method: "POST", body: JSON.stringify(QUEUED) }));
    h.verify.mockRejectedValue(new h.SignatureError("no"));
    const forged = await call(JSON.stringify(QUEUED));
    expect([bare.status, forged.status]).toEqual([401, 401]);
    expect(h.run).not.toHaveBeenCalled();
    expect(h.report).not.toHaveBeenCalled();
  });

  it("answers 500 and reports when the signature cannot be checked", async () => {
    h.verify.mockRejectedValue(new Error("no signing key"));
    expect((await call(JSON.stringify(QUEUED))).status).toBe(500);
    expect(h.report).toHaveBeenCalledOnce();
    expect(h.run).not.toHaveBeenCalled();
  });

  it.each(["not json", "{}", JSON.stringify({ ...QUEUED, saleId: "" }), JSON.stringify(JOB), JSON.stringify({ ...QUEUED, retries: 1.5 }), "null"])("stops and reports a body that is no marking job: %s", async (body) => {
    const res = await call(body);
    expect([res.status, res.headers.get("Upstash-NonRetryable-Error")]).toEqual([489, "true"]);
    expect(h.report).toHaveBeenCalledOnce();
    expect(h.run).not.toHaveBeenCalled();
  });

  it("stops, and reports once as an error, when another try cannot help", async () => {
    h.run.mockRejectedValue(new MarkCopyStoppedError("wrong_sha", "the file is not the approved one"));
    const res = await call(JSON.stringify(QUEUED));
    expect([res.status, res.headers.get("Upstash-NonRetryable-Error")]).toEqual([489, "true"]);
    expect(h.report).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: "MarkCopyStoppedError" }), expect.objectContaining({ level: "error", tags: { path: "wrong_sha", provider: "whop" } }));
  });

  it("asks for another try after any other fault, and reports it", async () => {
    h.run.mockRejectedValue(new Error("store is down"));
    const res = await call(JSON.stringify(QUEUED));
    expect([res.status, res.headers.get("Upstash-NonRetryable-Error")]).toEqual([503, null]);
    expect(h.report).toHaveBeenCalledExactlyOnceWith(expect.any(Error), expect.objectContaining({ level: "warning" }));
  });

  it("asks for another try while a second run holds the lock, and reports nothing", async () => {
    h.run.mockRejectedValue(new WebhookInFlightError("k"));
    expect((await call(JSON.stringify(QUEUED))).status).toBe(503);
    expect(h.report).not.toHaveBeenCalled();
  });

  it.each([["a held lock", () => new WebhookInFlightError("k")], ["a site that is not set up", () => new Error("BUYER_MARK_KEY is missing")]])("reports %s on the last try as an error", async (_name, fault) => {
    h.run.mockRejectedValue(fault());
    expect((await call(JSON.stringify(QUEUED), { "upstash-retried": String(QUEUED.retries) })).status).toBe(503);
    expect(h.report).toHaveBeenCalledExactlyOnceWith(expect.any(Error), expect.objectContaining({ level: "error", tags: { path: "last_try_failed", provider: "whop" } }));
  });

  it.each([
    ["ends the job", 489, (cause: Error) => new MarkCopyStoppedError("tries_used_up", `the last try failed: ${cause.message}`, { cause })],
    ["asks for another try", 503, (cause: Error) => cause],
  ])("reports a refused address that %s with the names of the fault only", async (_name, status, wrap) => {
    const refused = new DeliveryPendingError("pay_1", new RangeError("refused for ann@example.com"));
    h.run.mockRejectedValue(wrap(refused));
    expect((await call(JSON.stringify(QUEUED))).status).toBe(status);
    expect(h.report).toHaveBeenCalledOnce();
    const seen: Error[] = [];
    for (let at: unknown = h.report.mock.calls[0]?.[0]; at instanceof Error; at = at.cause) seen.push(at);
    expect(seen.map((err) => err.name).slice(-2)).toEqual(["DeliveryPendingError", "RangeError"]);
    expect(seen.map((err) => `${err.message} ${err.stack}`).join(" ")).not.toContain("@example.com");
    expect(seen[0]?.message).toContain("marking job failed");
  });

  it("knows its last try from the count QStash sends", async () => {
    const last = QUEUED.retries;
    for (const retried of [last - 1, last]) await call(JSON.stringify(QUEUED), { "upstash-retried": String(retried) });
    expect(h.run.mock.calls.map(([, run]) => run)).toEqual([{ tries: last, lastTry: false }, { tries: last + 1, lastTry: true }]);
  });

  it.each(["", "x", "-1", "1.5", "1e3", "NaN"])("counts from the start when QStash sends no whole number: %j", async (retried) => {
    await call(JSON.stringify(QUEUED), { "upstash-retried": retried });
    expect(h.run).toHaveBeenCalledExactlyOnceWith(JOB, { tries: 1, lastTry: false });
  });
});
