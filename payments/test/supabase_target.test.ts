import { describe, it, expect } from "vitest";
import {
  assertSupabaseTarget,
  checkKeyAcceptedBy,
  checkUrlMatchesRef,
  SupabaseTargetError,
  type FetchLike,
} from "../src/supabase_target";

const TEST_REF = "wmagphohfsbjolssqctf";
const PROD_REF = "hywqftbcjhfjegypzpzd";
const TEST_URL = `https://${TEST_REF}.supabase.co`;

/** A fake project: accepts only keys that belong to it. Records the URL it was asked about. */
function fakeProject(ref: string, acceptedKeys: string[], calls: string[] = []): FetchLike {
  return async (input, init) => {
    calls.push(input);
    const key = init?.headers?.apikey ?? "";
    const host = new URL(input).hostname;
    if (host !== `${ref}.supabase.co`) return { status: 404 };
    return { status: acceptedKeys.includes(key) ? 200 : 401 };
  };
}

async function reasonOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    return err instanceof SupabaseTargetError ? err.reason : `not a target error: ${String(err)}`;
  }
  return "passed";
}

describe("checkUrlMatchesRef", () => {
  it("accepts the expected project host and returns its origin", () => {
    expect(checkUrlMatchesRef(`${TEST_URL}/rest/v1/`, TEST_REF)).toBe(TEST_URL);
  });
  it("refuses a different project's host (the production URL when test is expected)", () => {
    expect(() => checkUrlMatchesRef(`https://${PROD_REF}.supabase.co`, TEST_REF)).toThrow(SupabaseTargetError);
  });
  it("refuses a host that only contains the ref as a substring", () => {
    expect(() => checkUrlMatchesRef(`https://evil-${TEST_REF}.supabase.co`, TEST_REF)).toThrow(/url_ref_mismatch/);
  });
  it("refuses a non-https URL", () => {
    expect(() => checkUrlMatchesRef(`http://${TEST_REF}.supabase.co`, TEST_REF)).toThrow(/url_not_https/);
  });
  it("refuses a missing URL", () => {
    expect(() => checkUrlMatchesRef(undefined, TEST_REF)).toThrow(/url_missing/);
  });
});

describe("checkKeyAcceptedBy", () => {
  it("passes when the project accepts the key", async () => {
    const f = fakeProject(TEST_REF, ["key-of-test"]);
    await expect(checkKeyAcceptedBy(TEST_URL, "key-of-test", f, 1000)).resolves.toBeUndefined();
  });
  it("refuses a key that belongs to another project (401)", async () => {
    const f = fakeProject(TEST_REF, ["key-of-test"]);
    expect(await reasonOf(checkKeyAcceptedBy(TEST_URL, "key-of-production", f, 1000))).toBe("key_rejected");
  });
  it("refuses a missing key without calling the network", async () => {
    const calls: string[] = [];
    const f = fakeProject(TEST_REF, ["key-of-test"], calls);
    expect(await reasonOf(checkKeyAcceptedBy(TEST_URL, undefined, f, 1000))).toBe("key_missing");
    expect(calls).toHaveLength(0);
  });
  it("reports an unreachable health endpoint as its own reason, never as a pass", async () => {
    const boom: FetchLike = async () => {
      throw new TypeError("fetch failed");
    };
    expect(await reasonOf(checkKeyAcceptedBy(TEST_URL, "key-of-test", boom, 1000))).toBe("health_unreachable");
  });
});

describe("assertSupabaseTarget (URL and key together)", () => {
  it("passes when the URL is the expected project and the key belongs to it", async () => {
    const f = fakeProject(TEST_REF, ["key-of-test"]);
    await expect(
      assertSupabaseTarget({ url: TEST_URL, key: "key-of-test", expectedRef: TEST_REF, fetchImpl: f, timeoutMs: 1000 }),
    ).resolves.toBe(TEST_URL);
  });
  it("refuses a test URL paired with a production key (the mixed pair the Preview trace could not rule out)", async () => {
    const f = fakeProject(TEST_REF, ["key-of-test"]);
    expect(
      await reasonOf(assertSupabaseTarget({ url: TEST_URL, key: "key-of-production", expectedRef: TEST_REF, fetchImpl: f, timeoutMs: 1000 })),
    ).toBe("key_rejected");
  });
  it("refuses a production URL when test is expected, before any key is sent", async () => {
    const calls: string[] = [];
    const f = fakeProject(PROD_REF, ["key-of-production"], calls);
    expect(
      await reasonOf(assertSupabaseTarget({ url: `https://${PROD_REF}.supabase.co`, key: "key-of-production", expectedRef: TEST_REF, fetchImpl: f, timeoutMs: 1000 })),
    ).toBe("url_ref_mismatch");
    expect(calls).toHaveLength(0);
  });
});
