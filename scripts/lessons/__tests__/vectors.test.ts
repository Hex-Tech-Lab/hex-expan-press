import { describe, expect, test } from "vitest";
import { classifyVector, vectorScores } from "../vectors";

describe("classifyVector", () => {
  test("a regex bypass that also names a secret classifies as V2 (two hits beat one)", () => {
    expect(classifyVector("This regex bypass lets the secret through")).toBe("V2");
  });

  test("text with no keyword hit classifies as new", () => {
    expect(classifyVector("looks fine to me")).toBe("new");
  });

  test("a tie goes to the lower vector number", () => {
    // one V1 hit ("readme") and one V3 hit ("silent")
    expect(classifyVector("readme silent")).toBe("V1");
  });
});

describe("classifyVector: representative findings for the 2026-12-01 vectors (audit: behaviour, not keys)", () => {
  test("V11: a buyer email stored with no retention or erasure path", () => {
    expect(classifyVector("buyer email is stored with no retention or erasure path")).toBe("V11");
  });

  test("V12: a multi-step write that can be left half-written", () => {
    expect(classifyVector("two writes are not atomic: a failure between them leaves a partial write")).toBe("V12");
  });

  test("V13: the same failure is reported twice to Sentry", () => {
    expect(classifyVector("the same failure is reported twice: duplicate Sentry report")).toBe("V13");
  });

  test("V14: a migration is applied after the deploy that needs it, so rollout order is wrong", () => {
    expect(classifyVector("migration order: apply before deploy, rollout order is wrong")).toBe("V14");
  });
});

describe("classifyVector: representative findings for the 2026-12-24 vectors", () => {
  test.each([
    ["V15", "two amounts in different currencies are ordered by number, so a partial refund counts as a full refund"],
    ["V16", "one checkout is shared by every buyer, so its mark is no proof of consent for this person"],
    ["V17", "the early return for a sale already marked skips the check that another provider sold it"],
    ["V17", "a refund on a switched-off rail never reaches the audit check"],
    ["V18", "the fake upsert ignored its options"],
    ["V18", "the mock ignores the option and state leaks into other tests"],
  ] as const)("%s: %s", (vector, text) => {
    expect(classifyVector(text)).toBe(vector);
  });
});

describe("classifyVector: words that also have an everyday meaning", () => {
  test.each([
    ["the webhook trigger fires on every order", "V14"],
    ["a deployment rollback restores the old build", "V12"],
    ["the cache purge and log retention run nightly", "V11"],
    ["a retry hits the same failure", "V13"],
    ["the row is proof of delivery", "V16"],
  ] as const)("%s is not %s", (text, vector) => {
    expect(vectorScores(text)[vector]).toBe(0);
  });

  test.each([
    ["the workflow trigger is missing", "V14"],
    ["the transaction rollback is skipped", "V12"],
    ["purge of old emails never runs", "V11"],
    ["old emails are never purged", "V11"],
  ] as const)("%s is %s", (text, vector) => {
    expect(vectorScores(text)[vector]).toBeGreaterThan(0);
  });
});

describe("vectorScores", () => {
  test("reports every vector and new, all zero when nothing matches", () => {
    const scores = vectorScores("nothing relevant here");
    expect(Object.keys(scores).sort()).toEqual(
      ["new", "V1", "V2", "V3", "V4", "V5", "V6", "V7", "V8", "V9", "V10", "V11", "V12", "V13", "V14", "V15", "V16", "V17", "V18", "V19", "V20"].sort(),
    );
    expect(Object.values(scores).every((n) => n === 0)).toBe(true);
  });
});

describe("classifyVector: representative findings for the 2026-12-25 vectors", () => {
  test.each([
    ["V19", "this can put another linked creator user's legal name on the agreement; filter by signed_by"],
    ["V19", "the signer's name came from the newest C1 consent of the book"],
    ["V20", "a mode-less Creem credential can still deliver a recorded sale: SALE_MODE_UNKNOWN is checked later"],
    ["new", "the column signed_by has no comment"],
    ["new", "the parser is mode-less"],
    ["V20", "a test-mode envelope is treated like a live-mode one because provider_mode is never read"],
  ])("%s", (vector, text) => {
    expect(classifyVector(text)).toBe(vector);
  });
});
