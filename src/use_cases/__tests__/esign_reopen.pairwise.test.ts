import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ client: vi.fn(), report: vi.fn() }));
vi.mock("@supabase/supabase-js", () => ({ createClient: () => h.client() }));
vi.mock("../../../payments/src/supabase_admin.ts", () => ({ getSupabaseAdmin: async () => h.client() }));
vi.mock("../../infrastructure/fault_reporter.ts", () => ({ reportPaymentFault: h.report }));

import { SupabaseAdapter } from "../../adapters/database/supabase.adapter.ts";
import { CompositeEsignAdapter } from "../../adapters/esign/esign.factory.ts";
import { ESIGN_CONFIG } from "../../config/esign.ts";
import { createEsignEnvelopeUseCase } from "../create_esign_envelope.ts";

type Row = Record<"Records" | "Consent" | "Wording" | "Key" | "Pdf" | "Firma" | "Signer", string>;
const file = (kind: string) => fileURLToPath(new URL(`../../../docs/testing/pairwise/esign_reopen.${kind}`, import.meta.url));
const rowsText = readFileSync(file("rows.tsv"), "utf8");
const [header, ...lines] = rowsText.trim().split("\n").map((line) => line.trim().split("\t"));
const rows = lines.map((values) => Object.fromEntries(values.map((value, i) => [header[i], value])) as Row);

const NEW = "https://app.firma.dev/signing/new";
const OPEN = "https://app.firma.dev/signing/rec_1";
const DONE = "https://site.example.test/creator/consents/esign_done?product=p1";
const FAULT = "fault";
const OLD_WORDING = "v0.1";
const PDF = "a".repeat(64);
const AGREEMENT = { document_path: "legal-docs/agreements/a.pdf", document_sha256: PDF, document_title: "Creator Publishing Agreement", creator_split_pct: 50 };

/** The recipients could not be read: a new agreement goes out, and that is reported. */
const UNREADABLE = ["no_results", "no_id", "not_found", "down"];

function expected(r: Row): string {
  if (r.Records === "read_fails" || r.Consent === "read_fails") return FAULT;
  if (r.Records === "none" || r.Consent === "present" || r.Wording === "other" || r.Key === "other_mode" || r.Pdf === "replaced") return NEW;
  if (["down", "no_status", "no_sent"].includes(r.Firma)) return FAULT;
  if (r.Firma === "finished") return DONE;
  if (r.Firma !== "open" && r.Firma !== "partly_signed") return NEW;
  return r.Signer === "same" || r.Signer === "other_case" ? OPEN : NEW;
}

const STATES: Record<string, unknown> = {
  open: { status: { sent: true, finished: false } },
  draft: { status: { sent: false, finished: false } },
  partly_signed: { status: { sent: true, finished: true }, is_partial: true },
  finished: { status: { sent: true, finished: true } },
  cancelled: { status: { sent: true, cancelled: true } },
  declined: { status: { sent: true, declined: true } },
  expired: { status: { sent: true, expired: true } },
  no_status: {},
  no_sent: { status: {} },
};
const recipient = (over: object) => ({ results: [{ id: "rec_1", email: "ada@example.test", first_name: "Ada Mary", last_name: "Creator", ...over }] });
const RECIPIENTS: Record<string, unknown> = {
  same: recipient({}),
  other_case: recipient({ email: "Ada@Example.test" }),
  other_name: recipient({ last_name: "Other" }),
  other_email: recipient({ email: "old@example.test" }),
  no_results: {},
  no_id: recipient({ id: undefined }),
};

const reads: string[] = [];
const filters: unknown[][] = [];

/** One table per from(); every filter returns the chain, and the last step answers. */
function database(r: Row) {
  const answer = (table: string, columns: string) => {
    if (table === "product_agreements") return { data: [AGREEMENT], error: null };
    if (table === "esign_envelopes") {
      if (r.Records === "read_fails") return { data: null, error: { message: "read down" } };
      // The wording now shown comes from the request itself: these tests are B2B and import nothing from payments/.
      const row = { provider: "firma", envelope_id: "env_1", wording: r.Wording, pdf: r.Pdf, provider_mode: r.Key === "same_mode" ? "test" : "live" };
      return { data: r.Records === "one" ? [row] : [], error: null };
    }
    if (columns.includes("typed_name")) return { data: [{ id: "c1", kind: "C1_data_accuracy", product_id: "p1", supersedes: null, supersedes_ids: null, typed_name: "Ada Mary Creator", decision: "given", signed_by: "u1" }], error: null };
    return r.Consent === "read_fails" ? { data: null, error: { message: "read down" } } : { data: r.Consent === "present" ? [{ external_ref: "env_1" }] : [], error: null };
  };
  return {
    from: (table: string) => {
      let columns = "";
      const chain: Record<string, unknown> = {
        select: (wanted: string) => ((columns = wanted), chain),
        in: async () => answer(table, columns),
        limit: async (most: number) => {
          if (table !== "esign_envelopes") return answer(table, columns);
          filters.push(["limit", most]);
          const found = answer(table, columns);
          const wording = filters.find(([, column]) => column === "text_version")?.[2];
          const pdf = filters.find(([, column]) => column === "document_sha256")?.[2];
          return { ...found, data: found.data?.filter((row) => !("wording" in row) || ((wording === undefined || row.wording === (wording === OLD_WORDING ? "other" : "same")) && (pdf !== PDF || row.pdf === "same"))) ?? null };
        },
      };
      for (const step of ["eq", "gte", "order"]) {
        chain[step] = (...args: unknown[]) => {
          if (table === "esign_envelopes") filters.push([step, ...args]);
          return chain;
        };
      }
      return chain;
    },
  };
}

function firma(r: Row) {
  return async (url: string) => {
    reads.push(new URL(url).pathname.split("/signing-requests/")[1]);
    const people = url.endsWith("/users");
    if (people && r.Signer === "not_found") return new Response("{}", { status: 404 });
    if (people ? r.Signer === "down" : r.Firma === "down") return new Response("{}", { status: 503 });
    if (r.Firma === "deleted") return new Response("{}", { status: 404 });
    return new Response(JSON.stringify(people ? RECIPIENTS[r.Signer] : STATES[r.Firma]));
  };
}

const settings = {
  getPortalSettings: async () => ({
    esign: { strategy: { mode: "1d", distribution: [{ provider: "firma", weight: 100 }], fallbacks: [] }, signerNameReadAttempts: 1 },
  }),
} as unknown as Parameters<typeof createEsignEnvelopeUseCase>[1];

describe("a request while an earlier agreement exists (pairwise, docs/testing/pairwise/esign_reopen.model.txt)", () => {
  beforeEach(() => {
    reads.length = 0;
    filters.length = 0;
    h.report.mockReset();
    vi.stubEnv("SUPABASE_URL", "https://example.supabase.co");
    vi.stubEnv("SUPABASE_SECRET_KEY", "unit-test");
    vi.stubEnv("FIRMA_API_KEY", "firma_test_unit");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("the rows are what PICT makes from the model", () => {
    expect(execFileSync("/usr/local/bin/pict", [file("model.txt"), `/e:${file("seed.tsv")}`], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })).toBe(rowsText);
    expect(new Set(rows.map(expected))).toEqual(new Set([NEW, OPEN, DONE, FAULT]));
  });

  it.each(rows)("records $Records, consent $Consent, wording $Wording, key $Key, PDF $Pdf, Firma $Firma, signer $Signer", async (r) => {
    h.client.mockReturnValue(database(r));
    vi.stubGlobal("fetch", vi.fn(firma(r)));
    const create = vi.spyOn(CompositeEsignAdapter.prototype, "createEnvelope").mockResolvedValue({ envelopeId: "env_2", signUrl: NEW });

    const result = await createEsignEnvelopeUseCase(
      { productId: "p1", userId: "u1", userEmail: "ada@example.test", hostUrl: "https://site.example.test" },
      settings,
      new SupabaseAdapter(),
    ).then(({ signUrl }) => signUrl, () => FAULT);

    expect(result).toBe(expected(r));
    expect(create).toHaveBeenCalledTimes(result === NEW ? 1 : 0); // only then can a second agreement be mailed
    const path = result === FAULT ? "earlier_envelope" : UNREADABLE.includes(r.Signer) ? "earlier_recipients" : null;
    expect(h.report.mock.calls.map(([, context]) => context)).toEqual(path ? [{ area: "esign.prepare", level: "error", tags: { path } }] : []);
    // Firma is asked only about an envelope that could still stand.
    const asked = r.Records === "one" && r.Consent === "absent" && r.Wording === "same" && r.Key === "same_mode" && r.Pdf === "same";
    expect(reads[0]).toBe(asked ? "env_1" : undefined);
  });

  it("looks only at this person's agreements for this book, as long as one can be signed, newest first", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-26T10:00:00Z") });
    try {
      h.client.mockReturnValue(database({ ...rows[0], Records: "none" }));
      vi.spyOn(CompositeEsignAdapter.prototype, "createEnvelope").mockResolvedValue({ envelopeId: "env_2", signUrl: NEW });
      await createEsignEnvelopeUseCase({ productId: "p1", userId: "u1", userEmail: "ada@example.test", hostUrl: "https://site.example.test" }, settings, new SupabaseAdapter());
    } finally {
      vi.useRealTimers();
    }
    expect(filters).toEqual([
      ["eq", "product_id", "p1"],
      ["eq", "signer_id", "u1"],
      ["eq", "kind", "C3_revenue_split"],
      ["eq", "text_version", expect.stringMatching(/^v(?!0\.1$)\d+\.\d+/)],
      ["eq", "document_sha256", PDF],
      ["eq", "creator_split_pct", 50],
      ["gte", "created_at", "2026-12-19T10:00:00.000Z"],
      ["order", "created_at", { ascending: false }],
      ["order", "envelope_id", { ascending: true }],
      ["limit", ESIGN_CONFIG.reopen_read_limit],
    ]);
  });

  /** Several earlier envelopes, newest first. The rest of the row is a request that could open one again. */
  const several = (envelopes: string[], signed: unknown) => {
    const one = database(rows[0]);
    h.client.mockReturnValue({
      from: (table: string) => {
        const chain: Record<string, unknown> = { ...one.from(table), select: () => chain, gte: () => chain, order: () => chain };
        chain.eq = () => chain;
        chain.in = async (_column: string, refs: string[]) => ({ data: Array.isArray(signed) ? refs.filter((ref) => signed.includes(ref)).map((external_ref) => ({ external_ref })) : signed, error: null });
        chain.limit = async (most: number) => {
          if (table === "product_agreements") return { data: [AGREEMENT], error: null };
          if (table === "esign_envelopes") return { data: envelopes.slice(0, most).map((envelope_id) => ({ provider: "firma", envelope_id, provider_mode: envelope_id.startsWith("live") ? "live" : "test" })), error: null };
          return { data: [{ id: "c1", kind: "C1_data_accuracy", product_id: "p1", supersedes: null, supersedes_ids: null, typed_name: "Ada Mary Creator", decision: "given", signed_by: "u1" }], error: null };
        };
        return chain;
      },
    });
  };
  const request = () =>
    createEsignEnvelopeUseCase({ productId: "p1", userId: "u1", userEmail: "ada@example.test", hostUrl: "https://site.example.test" }, settings, new SupabaseAdapter());
  /** Firma holds env_open as waiting, and every other envelope as declined. */
  const onlyOpen = () =>
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      reads.push(new URL(url).pathname.split("/signing-requests/")[1]);
      return new Response(JSON.stringify(url.endsWith("/users") ? RECIPIENTS.same : url.endsWith("/env_open") ? STATES.open : STATES.declined));
    }));

  it.each([
    ["behind a newer declined one", ["env_1", "env_open"], [], OPEN, ["env_1", "env_open", "env_open/users"]],
    ["behind more signed ones than Firma is asked about", ["s1", "s2", "s3", "s4", "env_open"], ["s1", "s2", "s3", "s4"], OPEN, ["env_open", "env_open/users"]],
    ["behind more of the other key mode than Firma is asked about", ["live1", "live2", "live3", "env_open"], [], OPEN, ["env_open", "env_open/users"]],
    ["behind as many declined ones as Firma is asked about", ["d1", "d2", "d3", "env_open"], [], NEW, ["d1", "d2", "d3"]],
  ])("the waiting agreement %s", async (_name, envelopes, signed, signUrl, asked) => {
    several(envelopes, signed);
    onlyOpen();
    vi.spyOn(CompositeEsignAdapter.prototype, "createEnvelope").mockResolvedValue({ envelopeId: "env_2", signUrl: NEW });
    await expect(request()).resolves.toEqual({ signUrl });
    expect(reads).toEqual(asked);
  });

  it("asks for no second agreement's recipients after an answer that cannot be read, and reports once", async () => {
    several(["env_1", "env_2"], []);
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      reads.push(new URL(url).pathname.split("/signing-requests/")[1]);
      return new Response(JSON.stringify(url.endsWith("/users") ? {} : STATES.open));
    }));
    vi.spyOn(CompositeEsignAdapter.prototype, "createEnvelope").mockResolvedValue({ envelopeId: "env_3", signUrl: NEW });
    await expect(request()).resolves.toEqual({ signUrl: NEW });
    expect(reads).toEqual(["env_1", "env_1/users"]);
    expect(h.report).toHaveBeenCalledOnce();
  });

  it.each([[null], [{}]])("stops when the consent of an earlier agreement is answered with %j and no error", async (answer) => {
    several(["env_open"], answer);
    onlyOpen();
    const create = vi.spyOn(CompositeEsignAdapter.prototype, "createEnvelope");
    await expect(request()).rejects.toThrow("neither rows nor an error");
    expect(create).not.toHaveBeenCalled();
  });
});
