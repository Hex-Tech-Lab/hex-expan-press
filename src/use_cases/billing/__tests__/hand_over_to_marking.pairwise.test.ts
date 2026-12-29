// handOverToMarking against every row of docs/testing/pairwise/buyer_copy_handover.model.txt.
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DeliveryBlockedError } from "../../../../payments/src/delivery_errors.ts";
import type { SaleRecord } from "../../../../payments/src/ledger.ts";
import { GLOBAL } from "../../../../payments/src/settings_registry.ts";

const h = vi.hoisted(() => ({ steps: [] as string[], from: vi.fn(), begun: vi.fn(), confirmed: vi.fn(), save: vi.fn(), recorded: vi.fn(), queue: vi.fn(), gaps: vi.fn() }));
vi.mock("../../../../payments/src/supabase_admin.ts", () => ({ getSupabaseAdmin: async () => ({ from: h.from }) }));
vi.mock("../../../../payments/src/delivery.ts", () => ({
  productionDeps: () => ({ db: { productForAlias: async () => ({ id: "p1", title: "T", releasePath: "older/path.pdf" }) } }),
  saleDeliveryConfirmed: h.confirmed,
}));
vi.mock("../../../../payments/src/delivery_sends_store.ts", () => ({ deliverySendBegun: h.begun }));
vi.mock("../../../../payments/src/ledger.ts", async (original) => ({ ...(await original<object>()), persistSaleContact: h.save, saleContactRecorded: h.recorded }));
vi.mock("../../../../payments/src/mark_queue.ts", () => ({ queueMarkCopy: h.queue }));
vi.mock("../marking_setup.ts", () => ({ markingSetupGaps: h.gaps }));
import { handOverToMarking } from "../hand_over_to_marking.ts";

type Row = Record<"Switch" | "Event" | "Row" | "Send" | "Release" | "Contact" | "Email" | "Capture" | "RowWrite" | "Queue", string>;
const [head, ...lines] = readFileSync(new URL("../../../../docs/testing/pairwise/buyer_copy_handover.rows.tsv", import.meta.url), "utf8").trim().split(/\r?\n/).map((l) => l.split("\t"));
const cases = lines.map((line) => Object.fromEntries(line.map((value, i) => [head[i], value])) as Row);
const SALE = { sale_id: "pay_1", provider: "whop", product_id: "prod_1" } as SaleRecord;
const RELEASES: Record<string, { release_path: string | null; release_sha256: string | null }> = {
  pdf: { release_path: "release/x/Book.pdf", release_sha256: "A".repeat(64) },
  other_format: { release_path: "release/x/Book.epub", release_sha256: "A".repeat(64) },
  no_file: { release_path: null, release_sha256: null },
  no_sha256: { release_path: "release/x/Book.pdf", release_sha256: null },
};
const ROW_READ: Record<string, { data: unknown; error: unknown }> = {
  absent: { data: null, error: null },
  there: { data: { status: "pending", attempts: 2, last_error: null }, error: null },
  purged: { data: { status: "purged" }, error: null },
  table_missing: { data: null, error: { code: "PGRST205", message: "no such table" } },
  read_fails: { data: null, error: { code: "57014", message: "database is down" } },
};

function expected(r: Row): "job" | "ordinary" | "blocked 422" | "blocked 503" | "fault" {
  if (r.Switch === "off" && (r.Event === "first" || r.Row === "absent" || r.Row === "table_missing")) return "ordinary";
  if (r.Row === "read_fails" || r.Row === "table_missing") return "fault";
  if (r.Row === "purged") return "job";
  if (r.Row === "there" && r.Send === "confirmed") return "job";
  if (r.Send !== "none" || r.Release === "other_format") return "ordinary";
  if (r.Release === "no_file") return "blocked 503";
  if (r.Release === "no_sha256") return "fault";
  if (r.Contact === "none") {
    if (r.Email === "missing") return "blocked 422";
    if (r.Capture === "off") return "fault";
    if (r.Email === "unusable") return "blocked 422";
    if (r.Email === "over") return r.Event === "repeated" ? "job" : "blocked 422";
  }
  return r.RowWrite === "fails" || r.Queue === "fails" ? "fault" : "job";
}

function stepsToJob(r: Row): string[] {
  if (r.Row === "purged" || r.Send === "confirmed") return [];
  if (r.Contact === "none" && r.Email === "over") return ["contact"];
  return [...(r.Contact === "none" ? ["contact"] : []), ...(r.Row === "absent" ? ["row"] : []), "queue"];
}

beforeEach(() => {
  vi.resetAllMocks();
  h.gaps.mockReturnValue([]);
  h.steps = [];
});

it.each([["pdf", "not ready"], ["other_format", false], ["pdf already sent", false]])("on a site that cannot make copies, a new sale of a %s: %s", async (kind, refused) => {
  vi.spyOn(GLOBAL.watermark, "enabled", "get").mockReturnValue(true);
  h.gaps.mockReturnValue(["R2_COPIES_BUCKET_NAME is not set"]);
  h.confirmed.mockResolvedValue(kind === "pdf already sent");
  h.begun.mockResolvedValue(false);
  const release = RELEASES[kind === "other_format" ? kind : "pdf"];
  const query = { select: () => query, eq: () => query, abortSignal: () => query, maybeSingle: async () => ({ data: null, error: null }), single: async () => ({ data: release, error: null }) };
  const upsert = vi.fn();
  h.from.mockReturnValue({ ...query, upsert });
  const answer = handOverToMarking({ sale: SALE, productAlias: "prod_1", buyerEmail: "a@b.test", firstEvent: true });
  // Refused: the provider sends the event again. False: the shared file is sent the ordinary way, for which this site has everything.
  if (refused) await expect(answer).rejects.toThrow("not ready for them: R2_COPIES_BUCKET_NAME is not set");
  else expect(await answer).toBe(false);
  for (const step of [h.save, h.queue, upsert]) expect(step).not.toHaveBeenCalled();
});

describe("a sale that has a row already", () => {
  /** The row as it is now, and what is written to it. */
  function withRow(row: object) {
    const updates: object[] = [];
    const query = { select: () => query, eq: () => query, abortSignal: () => query, maybeSingle: async () => ({ data: row, error: null }), then: undefined };
    const update = { eq: () => update, abortSignal: async () => ({ error: null }) };
    h.from.mockReturnValue({ ...query, update: (values: object) => (updates.push(values), update) });
    h.recorded.mockResolvedValue(true);
    return updates;
  }
  const again = () => handOverToMarking({ sale: SALE, deadlineAt: Date.now() + 60_000, productAlias: "prod_1", firstEvent: false });

  it("is queued again by hand after each time the job gave up, and only once for the same try", async () => {
    for (const attempts of [5, 5, 10]) {
      withRow({ status: "failed", attempts, last_error: "tries_used_up" });
      await again();
    }
    expect(h.queue.mock.calls.map(([, trigger]) => trigger)).toEqual(["webhook:failed:5:tries_used_up", "webhook:failed:5:tries_used_up", "webhook:failed:10:tries_used_up"]);
  });

  it.each([
    ["built", "link_not_sent", [{ last_error: null }]],
    ["built", null, []],
    ["failed", "tries_used_up", []],
  ])("%s with %s, and the buyer has the link: nothing is queued, and an old fault is cleared only on a built row", async (status, last_error, written) => {
    const updates = withRow({ status, attempts: 5, last_error });
    h.confirmed.mockResolvedValue(true);
    expect(await again()).toBe(true);
    expect(updates).toEqual(written);
    expect(h.queue).not.toHaveBeenCalled();
  });
});

describe("handing a sale to the marking job, every pair of the model", () => {
  it("the table reaches every end", () => {
    expect(new Set(cases.map(expected)).size).toBe(5);
  });

  it.each(cases.map((r) => [Object.values(r).join(" "), r] as const))("%s", async (_name, r) => {
    vi.spyOn(GLOBAL.watermark, "enabled", "get").mockReturnValue(r.Switch === "on");
    vi.spyOn(GLOBAL.payments, "sale_contacts_capture_enabled", "get").mockReturnValue(r.Capture === "on");
    let opened: unknown = null;
    h.from.mockImplementation((table: string) => {
      const answer = table === "products" ? { data: RELEASES[r.Release], error: null } : ROW_READ[r.Row];
      const query = { select: () => query, eq: () => query, abortSignal: () => query, maybeSingle: async () => answer, single: async () => answer };
      return {
        ...query,
        upsert: (row: unknown) => ({
          abortSignal: async () => {
            h.steps.push("row");
            opened = row;
            return { error: r.RowWrite === "fails" ? { message: "database is down" } : null };
          },
        }),
      };
    });
    h.confirmed.mockResolvedValue(r.Send === "confirmed");
    h.begun.mockResolvedValue(r.Send !== "none");
    h.save.mockImplementation(async () => {
      h.steps.push("contact");
      return r.Email === "over" ? "expired" : r.Email === "unusable" ? "conflict" : "inserted";
    });
    h.recorded.mockImplementation(async () => r.Contact === "stored_before" || (h.steps.includes("contact") && !["unusable", "over"].includes(r.Email)));
    h.queue.mockImplementation(async () => {
      h.steps.push("queue");
      if (r.Queue === "fails") throw new Error("quota");
    });

    const deadlineAt = Date.now() + 60_000;
    const outcome = await handOverToMarking({
      sale: SALE,
      deadlineAt,
      productAlias: "prod_1",
      firstEvent: r.Event === "first",
      ...(r.Email === "missing" ? {} : { buyerEmail: "a@b.test" }),
    }).then(
      (job) => (job ? "job" : "ordinary"),
      (err: unknown) => (err instanceof DeliveryBlockedError ? `blocked ${err.httpStatus}` : "fault"),
    );

    const end = expected(r);
    expect(outcome).toBe(end);
    // The job may find its row and its buyer as soon as it is queued, so both are written before.
    if (end === "job") expect(h.steps).toEqual(stepsToJob(r));
    if (end === "ordinary") expect(h.steps).toEqual([]);
    if (opened) expect(opened).toEqual({ provider: "whop", sale_id: "pay_1", product_id: "p1", release_path: "release/x/Book.pdf", release_sha256: "a".repeat(64) });
    if (h.steps.includes("queue")) expect(h.queue).toHaveBeenCalledExactlyOnceWith({ provider: "whop", saleId: "pay_1", productAlias: "prod_1" }, r.Row === "there" ? "webhook:pending:2:" : "webhook:new", deadlineAt);
    // With the switch off, a new sale reaches no table at all.
    if (r.Switch === "off" && r.Event === "first") expect(h.from).not.toHaveBeenCalled();
  });
});
