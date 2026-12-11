// H2 (single active attempt) and the agreement-title name (ADR 0075). The attempt store is an in-memory table here, so the real
// guard and the real reset transitions run: a create refused while an attempt is created or unresolved, allowed after an
// operator's manual reset. Test world only: the fault reporter is a mock and the network is a stub.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { FirmaAdapter } from "../firma.adapter.ts";
import { passthroughDownload } from "../../../../tests/helpers/esign-transport";
import { EsignActiveAttemptError } from "../../../domain/esign/esign_attempt.port.ts";
import { EsignResetForbiddenError, resetEsignAttempt } from "../../../use_cases/reset_esign_attempt.ts";
import { reportPaymentFault } from "../../../../payments/src/fault_reporter.ts";

type Row = { attemptId: string; productId: string; creatorId: string; status: string; providerRequestId?: string; resetBy?: string; resetAt?: string };

const memory = vi.hoisted(() => ({ rows: new Map<string, Row>(), failActiveLookup: false }));

vi.mock("../esign_attempt_store.ts", () => {
  const setStatus = (attemptId: string, from: string[], to: string, extra: Partial<Row> = {}) => {
    const row = memory.rows.get(attemptId);
    if (!row || !from.includes(row.status)) throw new Error(`esign attempt ${attemptId} is not ${from.join("/")}; ${to} refused`);
    Object.assign(row, { status: to }, extra);
  };
  return {
    SupabaseEsignCreateAttemptStore: class {
      async begin(a: { attemptId: string; creatorId: string; productId: string; createdAt: string }) {
        memory.rows.set(a.attemptId, { attemptId: a.attemptId, productId: a.productId, creatorId: a.creatorId, status: "pending" });
      }
      async findActiveAttempt(productId: string) {
        if (memory.failActiveLookup) throw new Error("esign active-attempt lookup failed (no code): connection reset");
        for (const row of memory.rows.values()) {
          if (row.productId === productId && (row.status === "created" || row.status === "unresolved")) {
            return { attemptId: row.attemptId, status: row.status as "created" | "unresolved" };
          }
        }
        return null;
      }
      async markCreated(attemptId: string, providerRequestId: string) {
        setStatus(attemptId, ["pending"], "created", { providerRequestId });
      }
      async markNotCreated(attemptId: string) {
        setStatus(attemptId, ["pending"], "not_created");
      }
      async markUnresolved(attemptId: string) {
        setStatus(attemptId, ["pending"], "unresolved");
      }
      async resetActiveAttempt(attemptId: string, reset: { resetBy: string; resetAt: string }) {
        setStatus(attemptId, ["created", "unresolved"], "reset", { resetBy: reset.resetBy, resetAt: reset.resetAt });
      }
    },
  };
});
vi.mock("../../../../payments/src/fault_reporter.ts", () => ({ reportPaymentFault: vi.fn() }));

const CREATOR_ID = "5f0c1d2e-3a4b-4c5d-8e6f-7a8b9c0d1e2f";
const PRODUCT_ID = "9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d";
const OPERATOR_ID = "1d2e3f4a-5b6c-4d7e-8f90-a1b2c3d4e5f6";
const TITLE = "Creator Publishing Agreement";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MS_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

const command = {
  agreementPath: "agreements/ann.pdf",
  agreementTitle: TITLE,
  signers: [{ name: "Ann Lee", email: "ann@example.com" }],
  metadata: { userId: CREATOR_ID, productId: PRODUCT_ID },
  redirectUrl: "https://example.com/done",
  webhookUrl: "https://example.com/webhook",
};

const abortError = () => Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });

/** Routes the global fetch the way Firma behaves for these tests. `create` answers the POST; the lookup answers `listStatus`. */
function routeFirma(create: (init: RequestInit) => Promise<Response>, listStatus = 200) {
  return vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/signing-requests/create-and-send")) return create(init ?? {});
    if (url.pathname.endsWith("/signing-requests")) {
      if (listStatus !== 200) return new Response("lookup down", { status: listStatus });
      return Response.json({ results: [], pagination: { current_page: 1, page_size: 50, total_count: 0, total_pages: 0 } });
    }
    throw new Error(`unexpected request ${url.pathname}`);
  });
}

function adapterWithPdf(): FirmaAdapter {
  const adapter = new FirmaAdapter(async () => [{ address: "93.184.216.34" }], passthroughDownload);
  vi.spyOn(adapter as unknown as { fetchAgreementPdf: (p: string) => Promise<Uint8Array> }, "fetchAgreementPdf").mockResolvedValue(new Uint8Array([1, 2, 3]));
  return adapter;
}

const createOk = async () => Response.json({ id: "sr_ok", status: "sent", recipients: [{ id: "rcp_ok" }] }, { status: 201 });

/** Puts an attempt for the product into `unresolved`: the create is sent, its response is lost, and the marker lookup is down. */
async function leaveUnresolvedAttempt(adapter: FirmaAdapter): Promise<string> {
  vi.stubGlobal("fetch", routeFirma(async () => { throw abortError(); }, 500));
  const err = await adapter.createEnvelope(command).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(Error);
  const [unresolved] = [...memory.rows.values()].filter((row) => row.status === "unresolved");
  expect(unresolved).toBeDefined();
  return unresolved.attemptId;
}

describe("H2: single active attempt per product", () => {
  beforeEach(() => {
    process.env.FIRMA_API_KEY = "test_key";
    memory.rows.clear();
    memory.failActiveLookup = false;
    vi.mocked(reportPaymentFault).mockClear();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.FIRMA_API_KEY;
  });

  it("a second create while an attempt is unresolved is refused with ESIGN_ACTIVE_ATTEMPT, and nothing is recorded or sent", async () => {
    const adapter = adapterWithPdf();
    const unresolvedId = await leaveUnresolvedAttempt(adapter);

    const fetchMock = routeFirma(createOk);
    vi.stubGlobal("fetch", fetchMock);
    const err = await adapter.createEnvelope(command).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(EsignActiveAttemptError);
    expect((err as EsignActiveAttemptError).code).toBe("ESIGN_ACTIVE_ATTEMPT");
    expect((err as EsignActiveAttemptError).activeAttemptId).toBe(unresolvedId);
    expect((err as EsignActiveAttemptError).activeStatus).toBe("unresolved");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(memory.rows.size).toBe(1);
    expect(vi.mocked(reportPaymentFault)).toHaveBeenCalledWith(
      expect.any(EsignActiveAttemptError),
      expect.objectContaining({ tags: expect.objectContaining({ path: "active_attempt_refused", reason: "active_attempt" }) }),
    );
  });

  it("a second create while an attempt is created is refused too", async () => {
    const adapter = adapterWithPdf();
    vi.stubGlobal("fetch", routeFirma(createOk));
    await adapter.createEnvelope(command);
    const err = await adapter.createEnvelope(command).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EsignActiveAttemptError);
    expect((err as EsignActiveAttemptError).activeStatus).toBe("created");
    expect(memory.rows.size).toBe(1);
  });

  it("after a manual reset by an admin, the same product may create again", async () => {
    const adapter = adapterWithPdf();
    const unresolvedId = await leaveUnresolvedAttempt(adapter);
    const store = (await import("../esign_attempt_store.ts")).SupabaseEsignCreateAttemptStore;
    const deps = { store: new store(), adminUserIds: [OPERATOR_ID] };

    await resetEsignAttempt({ attemptId: unresolvedId, operatorUserId: OPERATOR_ID }, deps);
    expect(memory.rows.get(unresolvedId)?.status).toBe("reset");

    const fetchMock = routeFirma(createOk);
    vi.stubGlobal("fetch", fetchMock);
    const result = await adapter.createEnvelope(command);
    expect(result).toEqual({ envelopeId: "sr_ok", signUrl: "https://app.firma.dev/signing/rcp_ok" });
    expect(fetchMock.mock.calls.filter((call) => String(call[0]).endsWith("/signing-requests/create-and-send"))).toHaveLength(1);
  });

  it("the reset records who performed it and when (UTC, milliseconds)", async () => {
    const adapter = adapterWithPdf();
    const unresolvedId = await leaveUnresolvedAttempt(adapter);
    const store = (await import("../esign_attempt_store.ts")).SupabaseEsignCreateAttemptStore;
    await resetEsignAttempt(
      { attemptId: unresolvedId, operatorUserId: OPERATOR_ID },
      { store: new store(), adminUserIds: [OPERATOR_ID], now: () => new Date("2026-12-12T10:15:30.123Z") },
    );
    const row = memory.rows.get(unresolvedId);
    expect(row?.resetBy).toBe(OPERATOR_ID);
    expect(row?.resetAt).toBe("2026-12-12T10:15:30.123Z");
    expect(row?.resetAt).toMatch(MS_ISO_RE);
  });

  it("a reset by someone who is not on the admin allowlist is refused and the attempt stays active", async () => {
    const adapter = adapterWithPdf();
    const unresolvedId = await leaveUnresolvedAttempt(adapter);
    const store = (await import("../esign_attempt_store.ts")).SupabaseEsignCreateAttemptStore;
    const err = await resetEsignAttempt(
      { attemptId: unresolvedId, operatorUserId: OPERATOR_ID },
      { store: new store(), adminUserIds: ["aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"] },
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EsignResetForbiddenError);
    expect((err as EsignResetForbiddenError).code).toBe("ESIGN_RESET_FORBIDDEN");
    expect(memory.rows.get(unresolvedId)?.status).toBe("unresolved");
  });

  it("an empty admin allowlist refuses every reset (fail closed)", async () => {
    const adapter = adapterWithPdf();
    const unresolvedId = await leaveUnresolvedAttempt(adapter);
    const store = (await import("../esign_attempt_store.ts")).SupabaseEsignCreateAttemptStore;
    await expect(
      resetEsignAttempt({ attemptId: unresolvedId, operatorUserId: OPERATOR_ID }, { store: new store(), adminUserIds: [] }),
    ).rejects.toBeInstanceOf(EsignResetForbiddenError);
    expect(memory.rows.get(unresolvedId)?.status).toBe("unresolved");
  });

  it("a failed active-attempt read fails closed: nothing is recorded or sent", async () => {
    memory.failActiveLookup = true;
    const fetchMock = routeFirma(createOk);
    vi.stubGlobal("fetch", fetchMock);
    const err = await adapterWithPdf().createEnvelope(command).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("active-attempt check");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(memory.rows.size).toBe(0);
  });
});

describe("ADR 0075: the signing request is named with the registry title and the attempt marker", () => {
  beforeEach(() => {
    process.env.FIRMA_API_KEY = "test_key";
    memory.rows.clear();
    memory.failActiveLookup = false;
    vi.mocked(reportPaymentFault).mockClear();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.FIRMA_API_KEY;
  });

  it("the envelope name is the agreement title followed by the attempt id, and the name no longer says Revenue-Split", async () => {
    const fetchMock = routeFirma(createOk);
    vi.stubGlobal("fetch", fetchMock);
    await adapterWithPdf().createEnvelope(command);
    const attemptId = memory.rows.keys().next().value as string;
    expect(attemptId).toMatch(UUID_RE);
    const sent = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as { name: string };
    expect(sent.name).toBe(`${TITLE} ${attemptId}`);
    expect(sent.name).not.toContain("Revenue-Split");
  });

  it("an empty agreement title is a configuration fault: no attempt is recorded and no request is sent", async () => {
    const fetchMock = routeFirma(createOk);
    vi.stubGlobal("fetch", fetchMock);
    const err = await adapterWithPdf().createEnvelope({ ...command, agreementTitle: "   " }).catch((e: unknown) => e) as Error;
    expect(err.message).toContain("agreementTitle is empty");
    expect(memory.rows.size).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a missing product id is a configuration fault: the single-active-attempt guard cannot run, so nothing is sent", async () => {
    const fetchMock = routeFirma(createOk);
    vi.stubGlobal("fetch", fetchMock);
    const err = await adapterWithPdf().createEnvelope({ ...command, metadata: { userId: CREATOR_ID } }).catch((e: unknown) => e) as Error;
    expect(err.message).toContain("metadata.productId is required");
    expect(memory.rows.size).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
