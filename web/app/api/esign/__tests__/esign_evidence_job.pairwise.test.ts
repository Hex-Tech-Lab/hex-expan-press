import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { qstashSignature } from "../../../../../tests/helpers/qstash-signature";

const h = vi.hoisted(() => ({ report: vi.fn(), fetchPdf: vi.fn(), upload: vi.fn(), state: vi.fn(), db: { findEnvelope: vi.fn(), hasConsentFor: vi.fn(), submitConsent: vi.fn(), listEnvelopesWithoutConsent: vi.fn(), listSignedAgreements: vi.fn(), readAgreementFile: vi.fn() }, copies: new Map<string, Uint8Array>(), openCopies: vi.fn(), audit: vi.fn(), enqueue: vi.fn() }));
vi.mock("../../../../../src/infrastructure/fault_reporter", () => ({ reportPaymentFault: h.report }));
vi.mock("../../../../../src/adapters/database/supabase.adapter", () => ({ SupabaseAdapter: class { constructor() { return h.db; } } }));
vi.mock("../../../../../src/adapters/esign/qstash_evidence_queue", () => ({ QstashEvidenceQueue: class { enqueue = h.enqueue; } }));
vi.mock("../../../../../src/adapters/esign/firma.adapter", () => ({ FirmaAdapter: class { fetchCompletedDocument = h.fetchPdf; uploadConsentEvidence = h.upload; envelopeState = h.state; canReopen = ({ providerMode }: { providerMode: string }) => providerMode === "test"; } }));
vi.mock("../../../../../src/adapters/storage/agreement_copies.adapter", () => ({ getAgreementCopiesAdapter: h.openCopies }));
vi.mock("@supabase/supabase-js", () => ({ createClient: () => ({ from: () => ({ upsert: (row: unknown, options: unknown) => ({ abortSignal: () => h.audit(row, options) }) }) }) }));

import { ESIGN_CONFIG } from "../../../../../src/config/esign";
import { POST as complete } from "../complete/route";
import { maxDuration, POST as reconcile } from "../reconcile/route";

const ORIGIN = "https://site.example.test";
const URL_COMPLETE = `${ORIGIN}/api/esign/complete`;
const URL_RECONCILE = `${ORIGIN}/api/esign/reconcile`;
const KEY = "current-key";
const SIGNER = "57596c19-c550-4bde-b17a-e87b86d005c5";
const WEBHOOK_JOB = { provider: "firma", envelopeId: "env_1" };
const BODIES: Record<string, string> = {
  // A job queued by the code before this one still names the sender of the message.
  from_webhook: JSON.stringify({ ...WEBHOOK_JOB, ip: "203.0.113.7", userAgent: "firma-webhook/1.0" }),
  from_daily_check: JSON.stringify(WEBHOOK_JOB),
  not_json: "not json",
  no_envelope_id: JSON.stringify({ ...WEBHOOK_JOB, envelopeId: undefined }),
};

const call = (post: typeof complete, url: string, body: string, signature?: string) =>
  post(new NextRequest(url, { method: "POST", body, headers: signature === undefined ? {} : { "upstash-signature": signature } }));

beforeEach(() => {
  vi.resetAllMocks();
  h.copies.clear();
  h.openCopies.mockImplementation(() => ({
    put: async (key: string, bytes: Uint8Array) => (h.copies.has(key) ? "already_there" : (h.copies.set(key, bytes), "written")),
    read: async (key: string) => h.copies.get(key) ?? null,
  }));
  h.db.listSignedAgreements.mockResolvedValue([]);
  vi.stubEnv("NEXT_PUBLIC_SITE_ORIGIN", ORIGIN);
  vi.stubEnv("QSTASH_CURRENT_SIGNING_KEY", KEY);
  vi.stubEnv("QSTASH_NEXT_SIGNING_KEY", "next-key");
  vi.stubEnv("SUPABASE_URL", "https://unit.test.supabase.co");
  vi.stubEnv("SUPABASE_SECRET_KEY", "unit-test-key");
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
});

const [header, ...lines] = readFileSync(new URL("../../../../../docs/testing/pairwise/esign_evidence_job.rows.tsv", import.meta.url), "utf8").trim().split("\n");
const names = header.trim().split("\t");
const rows = lines.map((line) => Object.fromEntries(line.trim().split("\t").map((v, i) => [names[i], v])) as Record<string, string>);

function expected(r: Record<string, string>): number {
  if (r.Signature !== "valid") return 401;
  const refused = r.Quarantine === "written" ? 489 : 503;
  if (r.Body === "not_json" || r.Body === "no_envelope_id") return refused;
  if (r.Record === "read_fails") return 500;
  if (r.Record === "absent") return refused;
  if (r.Consent === "present") return 200;
  if (r.Pdf === "not_ready") return 500;
  return r.Insert === "fails" ? 500 : 200;
}

describe("POST /api/esign/complete (pairwise, docs/testing/pairwise/esign_evidence_job.model.txt)", () => {
  it("covers the model", () => expect(rows.length).toBeGreaterThanOrEqual(16));

  it.each(rows)("$Signature signature, $Body, record $Record, consent $Consent, pdf $Pdf, stored file $Stored, insert $Insert, quarantine $Quarantine", async (r) => {
    const body = BODIES[r.Body];
    h.db.findEnvelope.mockImplementation(async (provider: string, envelopeId: string) => {
      if (r.Record === "read_fails") throw new Error("read failed");
      return r.Record === "absent" ? null : { provider, envelopeId, kind: "C3_revenue_split", productId: "p1", signerId: SIGNER, textVersion: "v1.0", providerMode: "test" };
    });
    h.db.hasConsentFor.mockResolvedValue(r.Consent === "present");
    h.fetchPdf.mockImplementation(async () => {
      if (r.Pdf === "not_ready") throw new Error("not finished");
      return new Uint8Array([1]);
    });
    // As Storage does it: a file that is already there is kept, and every upload answers with the kept file.
    let file: Uint8Array | undefined = { none: undefined, same: new Uint8Array([1]), other_version: new Uint8Array([2]) }[r.Stored];
    const kept = r.Stored === "other_version" ? new Uint8Array([2]) : new Uint8Array([1]);
    h.upload.mockImplementation(async (_path: string, bytes: Uint8Array) => (file ??= bytes));
    h.db.submitConsent.mockImplementation(async () => {
      if (r.Insert === "duplicate") throw Object.assign(new Error("duplicate"), { code: "23505", constraint: "consents_kind_external_ref_uidx" });
      if (r.Insert === "fails") throw new Error("insert failed");
    });
    h.audit.mockResolvedValue({ error: r.Quarantine === "written" ? null : { message: "down" } });
    const signature = { valid: qstashSignature(body, URL_COMPLETE, KEY), missing: undefined, forged: qstashSignature(body, URL_COMPLETE, "wrong-key"), other_route: qstashSignature(body, URL_RECONCILE, KEY) }[r.Signature];

    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await call(complete, URL_COMPLETE, body, signature);

    const status = expected(r);
    expect(res.status).toBe(status);
    expect(res.headers.get("upstash-nonretryable-error")).toBe(status === 489 ? "true" : null);
    if (status === 489 || status === 503) {
      const key = `WEBHOOK_TERMINAL_REJECT:esign:${createHash("sha256").update(body).digest("hex")}`;
      expect(h.audit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ idempotency_key: key }), { onConflict: "idempotency_key", ignoreDuplicates: true });
    }
    if (status === 401) expect(h.db.findEnvelope).not.toHaveBeenCalled();
    if (status === 200 && r.Consent === "absent") {
      expect(h.db.submitConsent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ externalRef: "env_1", userId: SIGNER, documentSha256: createHash("sha256").update(kept).digest("hex"), ip: null, userAgent: null }));
      expect(h.upload.mock.invocationCallOrder[0]).toBeLessThan(h.db.submitConsent.mock.invocationCallOrder[0]);
    } else if (status !== 500) expect(h.db.submitConsent).not.toHaveBeenCalled();
    // Every fault of a signed job is reported. An unsigned or forged call is not: anybody can make one.
    expect(h.report.mock.calls.length > 0).toBe(status !== 200 && status !== 401);
    expect(logged.mock.calls.length > 0).toBe(status === 401 && r.Signature !== "missing");
  });

  const record = { kind: "C3_revenue_split", productId: "p1", signerId: SIGNER, textVersion: "v1.0", providerMode: "test" };
  const signedCall = (body: string) => call(complete, URL_COMPLETE, body, qstashSignature(body, URL_COMPLETE, KEY));

  it.each([["not recorded yet: refused for good, and nothing is fetched", false, 489], ["recorded already: answered as done", true, 200]])("an envelope made with the other kind of key, %s", async (_name, recorded, status) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    h.db.findEnvelope.mockImplementation(async (provider: string, envelopeId: string) => ({ provider, envelopeId, ...record, providerMode: "live" }));
    h.db.hasConsentFor.mockResolvedValue(recorded);
    h.audit.mockResolvedValue({ error: null });
    expect((await signedCall(BODIES.from_webhook)).status).toBe(status);
    expect(h.fetchPdf).not.toHaveBeenCalled();
    expect(h.db.submitConsent).not.toHaveBeenCalled();
  });

  it("an envelope of the other kind of key is tried again while it cannot be read whether it is recorded", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    h.db.findEnvelope.mockImplementation(async (provider: string, envelopeId: string) => ({ provider, envelopeId, ...record, providerMode: "live" }));
    h.db.hasConsentFor.mockRejectedValue(new Error("database down"));
    expect((await signedCall(BODIES.from_webhook)).status).toBe(500);
    expect(h.audit).not.toHaveBeenCalled();
  });

  it("the webhook's job and the daily check's job for the same envelope, at the same time: one consent, both answered 200", async () => {
    h.db.findEnvelope.mockImplementation(async (provider: string, envelopeId: string) => ({ provider, envelopeId, ...record }));
    h.db.hasConsentFor.mockResolvedValue(false);
    // As Storage does it: the first upload is kept, and every upload answers with the kept file. Firma serves other bytes each time.
    let file: Uint8Array | undefined;
    h.upload.mockImplementation(async (_path: string, bytes: Uint8Array) => (file ??= bytes));
    let version = 0;
    h.fetchPdf.mockImplementation(async () => new Uint8Array([++version]));
    const stored: string[] = [];
    h.db.submitConsent.mockImplementation(async ({ externalRef }: { externalRef: string }) => {
      if (stored.includes(externalRef)) throw Object.assign(new Error("duplicate"), { code: "23505", constraint: "consents_kind_external_ref_uidx" });
      stored.push(externalRef);
    });
    const answers = await Promise.all([signedCall(BODIES.from_webhook), signedCall(BODIES.from_daily_check)]);
    expect(answers.map((a) => a.status)).toEqual([200, 200]);
    expect(h.db.submitConsent).toHaveBeenCalledTimes(2);
    expect(stored).toEqual(["env_1"]);
    // Whichever job won, the recorded fingerprint is that of the kept file.
    for (const [command] of h.db.submitConsent.mock.calls) expect(command.documentSha256).toBe(createHash("sha256").update(file!).digest("hex"));
  });

  it("the signed PDF also goes to the second store, and a fault there never fails the job", async () => {
    h.db.findEnvelope.mockImplementation(async (provider: string, envelopeId: string) => ({ provider, envelopeId, ...record }));
    h.db.hasConsentFor.mockResolvedValue(false);
    h.fetchPdf.mockResolvedValue(new Uint8Array([1]));
    h.upload.mockImplementation(async (_path: string, bytes: Uint8Array) => bytes);
    expect((await signedCall(BODIES.from_webhook)).status).toBe(200);
    expect(h.copies.get(`${SIGNER}/env_1.pdf`)).toEqual(new Uint8Array([1]));
    expect(h.report).not.toHaveBeenCalled();
    h.openCopies.mockImplementation(() => { throw new Error("not set up"); });
    expect((await signedCall(BODIES.from_webhook)).status).toBe(200);
    expect(h.report).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({ level: "warning", tags: { path: "after_signing" } }));
  });

  it("a passing fault whose text says 'validation failed' is tried again, never ended", async () => {
    h.db.findEnvelope.mockRejectedValue(new Error("certificate validation failed"));
    expect((await signedCall(BODIES.from_webhook)).status).toBe(500);
    expect(h.audit).not.toHaveBeenCalled();
  });
});

describe("job routes: deployment faults", () => {
  it.each([["QSTASH_CURRENT_SIGNING_KEY"], ["NEXT_PUBLIC_SITE_ORIGIN"]])("answers 500 and reports it when %s is not set", async (name) => {
    vi.stubEnv(name, "");
    if (name.startsWith("QSTASH")) vi.stubEnv("QSTASH_NEXT_SIGNING_KEY", "");
    const res = await call(complete, URL_COMPLETE, BODIES.from_webhook, qstashSignature(BODIES.from_webhook, URL_COMPLETE, KEY));
    expect(res.status).toBe(500);
    expect(h.report).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({ level: "error", tags: { path: "verify_failed", job: "complete" } }));
  });
});

describe("POST /api/esign/reconcile", () => {
  const run = () => call(reconcile, URL_RECONCILE, "{}", qstashSignature("{}", URL_RECONCILE, KEY));

  it("both steps with their last open requests fit into the time of the route", () => {
    const c = ESIGN_CONFIG;
    const missed = c.reconcile_budget_ms + c.api_read_timeout_ms + c.queue_publish_timeout_ms;
    const copies = c.agreement_copies_budget_ms + 3 * c.storage_fetch_timeout_ms;
    expect(missed + copies).toBeLessThan(maxDuration * 1000 - 30_000);
  });

  const NOTHING = { compared: 0, copied: 0, failed: 0, complete: true };

  it("the check of the copies runs also when the other step fails, and its faults make the answer 500", async () => {
    const pdf = new Uint8Array([1]);
    const signed = { path: "user/env.pdf", sha256: createHash("sha256").update(pdf).digest("hex") };
    h.db.listEnvelopesWithoutConsent.mockRejectedValueOnce(new Error("down")).mockResolvedValue([]);
    h.db.listSignedAgreements.mockResolvedValue([signed]);
    h.db.readAgreementFile.mockResolvedValue(pdf);
    const first = await run();
    expect(first.status).toBe(500);
    await expect(first.json()).resolves.toEqual({ ok: false, copies: { compared: 1, copied: 1, failed: 0, complete: true } });
    h.db.readAgreementFile.mockRejectedValue(new Error("gone"));
    const second = await run();
    expect(second.status).toBe(500);
    await expect(second.json()).resolves.toMatchObject({ ok: false, failed: 0, copies: { compared: 1, copied: 0, failed: 1 } });
  });

  it("does nothing without a signature for this address", async () => {
    expect((await call(reconcile, URL_RECONCILE, "{}")).status).toBe(401);
    expect((await call(reconcile, URL_RECONCILE, "{}", qstashSignature("{}", URL_COMPLETE, KEY))).status).toBe(401);
    expect(h.db.listEnvelopesWithoutConsent).not.toHaveBeenCalled();
  });

  it("answers 200 with the counts", async () => {
    h.db.listEnvelopesWithoutConsent.mockResolvedValue([{ provider: "firma", envelopeId: "env_1", providerMode: "test" }]);
    h.state.mockResolvedValue("finished");
    const res = await run();
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ ok: true, checked: 1, queued: 1, gone: 0, skipped: 0, failed: 0, complete: true, copies: NOTHING });
  });

  it("answers 500 when the run ends at its time budget, so that QStash repeats it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    h.db.listEnvelopesWithoutConsent.mockImplementation(async () => {
      vi.setSystemTime(Date.now() + ESIGN_CONFIG.reconcile_budget_ms + 1);
      return [{ provider: "firma", envelopeId: "env_1", providerMode: "test" }];
    });
    const res = await run().finally(() => vi.useRealTimers());
    expect(res.status).toBe(500);
    await expect(res.json()).resolves.toEqual({ ok: false, checked: 0, queued: 0, gone: 0, skipped: 0, failed: 0, complete: false, copies: NOTHING });
  });

  it.each([["one envelope cannot be checked", () => { h.db.listEnvelopesWithoutConsent.mockResolvedValue([{ provider: "firma", envelopeId: "env_1", providerMode: "test" }]); h.state.mockRejectedValue(new Error("down")); }],
    ["the list cannot be read", () => { h.db.listEnvelopesWithoutConsent.mockRejectedValue(new Error("down")); }]])("answers 500 and reports it when %s", async (_name, arrange) => {
    arrange();
    expect((await run()).status).toBe(500);
    expect(h.report).toHaveBeenCalledTimes(1);
  });
});
