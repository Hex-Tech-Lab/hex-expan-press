// Every combination of the states of both stores, for the daily check, the copy after signing and the download (ADR 0121).
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ESIGN_CONFIG } from "../../config/esign.ts";
import type { SecondAgreementStore, SignedAgreement } from "../../domain/esign/agreement_files.ts";

const report = vi.hoisted(() => vi.fn());
vi.mock("../../infrastructure/fault_reporter.ts", () => ({ reportPaymentFault: report }));
import { copyAgreement, keepSignedAgreementsUseCase, readSignedAgreement } from "../keep_signed_agreements.ts";

const SIGNED = new Uint8Array([1, 2, 3]);
const OTHER = new Uint8Array([9]);
const sha256 = createHash("sha256").update(SIGNED).digest("hex");
const agreement: SignedAgreement = { path: "user/env.pdf", sha256 };

const FIRST = ["good", "other_bytes", "unreadable"] as const;
const SECOND = ["good", "missing", "other_bytes", "unreadable", "refuses_writes"] as const;
type First = (typeof FIRST)[number];
type Second = (typeof SECOND)[number];
const ALL = FIRST.flatMap((first) => SECOND.map((second) => ({ first, second })));

function stores(first: First, second: Second) {
  let copy: Uint8Array | null = { good: SIGNED, missing: null, other_bytes: OTHER, unreadable: null, refuses_writes: null }[second];
  const put = vi.fn(async (_key: string, bytes: Uint8Array) => {
    if (second === "refuses_writes") throw new Error("no writes");
    if (copy) return "already_there" as const;
    copy = bytes;
    return "written" as const;
  });
  const store: SecondAgreementStore = {
    put,
    read: async () => {
      if (second === "unreadable") throw new Error("second is down");
      return copy;
    },
  };
  const files = {
    listSignedAgreements: vi.fn(async () => [agreement]),
    readAgreementFile: async () => {
      if (first === "unreadable") throw new Error("first is down");
      return first === "good" ? SIGNED : OTHER;
    },
  };
  return { files, store, put, copy: () => copy };
}

beforeEach(() => report.mockReset());

describe("the daily check", () => {
  it.each(ALL)("first $first, second $second", async ({ first, second }) => {
    const s = stores(first, second);
    const result = await keepSignedAgreementsUseCase(s.files, () => s.store);
    const makes = first === "good" && second === "missing";
    const fine = first === "good" && (second === "good" || second === "missing");
    expect(result).toEqual({ compared: 1, copied: makes ? 1 : 0, failed: fine ? 0 : 1, complete: true });
    const secondHasFault = second !== "good" && !makes;
    expect(report).toHaveBeenCalledTimes((first === "good" ? 0 : 1) + (secondHasFault ? 1 : 0));
    // Only the signed PDF is ever written, and nothing that is there is replaced.
    if (second === "other_bytes") expect(s.copy()).toBe(OTHER);
    if (first !== "good") expect(s.put).not.toHaveBeenCalled();
    if (makes) expect(s.copy()).toBe(SIGNED);
  });

  it("needs no second store while nothing is signed", async () => {
    const open = vi.fn();
    await expect(keepSignedAgreementsUseCase({ ...stores("good", "good").files, listSignedAgreements: async () => [] }, open)).resolves.toEqual({ compared: 0, copied: 0, failed: 0, complete: true });
    expect(open).not.toHaveBeenCalled();
  });

  it.each(FIRST)("a second store that is not set up is one fault, and the first copy is still checked: first %s", async (first) => {
    const result = await keepSignedAgreementsUseCase(stores(first, "good").files, () => { throw new Error("not set up"); });
    expect(result).toEqual({ compared: 1, copied: 0, failed: 1, complete: true });
    expect(report.mock.calls.map(([, o]) => o.tags.path)).toEqual(first === "good" ? ["second_store"] : ["second_store", "copy_check_failed"]);
  });

  it("stops at its time budget and says so; every agreement is reached over the runs", async () => {
    const s = stores("good", "good");
    const seen: string[] = [];
    const list = ["a", "b", "c"].map((path) => ({ path, sha256 }));
    const files = { listSignedAgreements: async () => list, readAgreementFile: async (path: string) => { seen.push(path); return SIGNED; } };
    for (let start = 0; start < 3; start++) {
      let calls = 0;
      const result = await keepSignedAgreementsUseCase(files, () => s.store, () => start + (calls++ < 2 ? 0 : ESIGN_CONFIG.agreement_copies_budget_ms + 1));
      expect(result).toEqual({ compared: 1, copied: 0, failed: 0, complete: false });
    }
    expect(seen.sort()).toEqual(["a", "b", "c"]);
    expect(report.mock.calls.map(([, o]) => o.tags.path)).toEqual(["run_incomplete", "run_incomplete", "run_incomplete"]);
  });
});

describe("the copy after signing", () => {
  it.each(SECOND)("second %s: it ends well only when the signed PDF is there", async (second) => {
    const s = stores("good", second);
    const run = copyAgreement(s.store, agreement, SIGNED);
    if (second === "good" || second === "missing") await expect(run).resolves.toBeUndefined();
    else await expect(run).rejects.toThrow();
  });

  it("never copies other bytes than the signed ones", async () => {
    const s = stores("good", "missing");
    await expect(copyAgreement(s.store, agreement, OTHER)).rejects.toThrow("not the signed one");
    expect(s.put).not.toHaveBeenCalled();
  });

  it("does not believe a store that says written and has nothing", async () => {
    await expect(copyAgreement({ put: async () => "written", read: async () => null }, agreement, SIGNED)).rejects.toThrow("not there after it was written");
  });
});

describe("the download", () => {
  it.each([...ALL, ...FIRST.map((first) => ({ first, second: "not_set_up" as const }))])("first $first, second $second", async ({ first, second }) => {
    const s = stores(first, second === "not_set_up" ? "good" : second);
    const open = second === "not_set_up" ? () => { throw new Error("not set up"); } : () => s.store;
    const bytes = await readSignedAgreement(agreement, s.files, open);
    expect(bytes).toBe(second === "good" || first === "good" ? SIGNED : null);
    expect(report).toHaveBeenCalledTimes(second === "good" ? 0 : first === "good" ? 1 : 2);
  });
});
