import { describe, it, expect } from "vitest";
import {
  assertSupabaseTarget,
  checkKeyAcceptedBy,
  checkUrlMatchesRef,
  selectExpectedRef,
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
  it("refuses a 403 Forbidden health answer as a rejected key", async () => {
    const f: FetchLike = async () => ({ status: 403 });
    expect(await reasonOf(checkKeyAcceptedBy(TEST_URL, "key-of-test", f, 1000))).toBe("key_rejected");
  });
  it("reports a 503 Service Unavailable health answer as unreachable, not as a rejected key", async () => {
    const f: FetchLike = async () => ({ status: 503 });
    expect(await reasonOf(checkKeyAcceptedBy(TEST_URL, "key-of-test", f, 1000))).toBe("health_unreachable");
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

describe("selectExpectedRef (environment selector, fails closed)", () => {
  const refs = { test: TEST_REF, production: PROD_REF };
  const pick = (envValue: string | undefined) => selectExpectedRef({ envName: "SUPABASE_TARGET_ENV", envValue, refs });

  it("selects the test ref for test", () => {
    expect(pick("test")).toBe(TEST_REF);
  });
  it("selects the production ref for production", () => {
    expect(pick("production")).toBe(PROD_REF);
  });
  it("trims surrounding whitespace from the selector", () => {
    expect(pick("  production \n")).toBe(PROD_REF);
  });
  it("refuses an unset selector instead of defaulting to either project", () => {
    expect(() => pick(undefined)).toThrow(/target_env_unset/);
    expect(() => pick("   ")).toThrow(/target_env_unset/);
  });
  it("refuses an unknown selector and does not echo its value", () => {
    let caught: unknown;
    try {
      pick("staging-secret-looking-value");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(SupabaseTargetError);
    expect((caught as SupabaseTargetError).reason).toBe("target_env_unknown");
    expect(String(caught)).not.toContain("staging-secret-looking-value");
  });
  it("refuses when the selected ref is empty in the registry", () => {
    expect(() => selectExpectedRef({ envName: "SUPABASE_TARGET_ENV", envValue: "production", refs: { test: TEST_REF, production: "" } })).toThrow(
      /expected_ref_unset/,
    );
  });
});

describe("checkUrlMatchesRef: no port, credentials, query or fragment", () => {
  it.each([
    ["a query", `${TEST_URL}/?x=1`],
    ["a fragment", `${TEST_URL}/#x`],
    ["a port", `${TEST_URL}:8443`],
    ["credentials", `https://user:pw@${TEST_REF}.supabase.co`],
  ])("refuses a URL with %s as url_not_origin", (_label, url) => {
    expect(() => checkUrlMatchesRef(url, TEST_REF)).toThrow(expect.objectContaining({ reason: "url_not_origin" }));
  });
  it("accepts the bare origin with a trailing slash", () => {
    expect(checkUrlMatchesRef(`${TEST_URL}/`, TEST_REF)).toBe(TEST_URL);
  });
});

describe("checkKeyAcceptedBy: the timeout aborts a stalled health request", () => {
  it("a health request that never answers is aborted at timeoutMs and reported as health_unreachable", async () => {
    let aborted = false;
    const stalled: FetchLike = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new DOMException("The operation was aborted.", "AbortError"));
        });
      });
    expect(await reasonOf(checkKeyAcceptedBy(TEST_URL, "key-of-test", stalled, 50))).toBe("health_unreachable");
    expect(aborted).toBe(true);
  });
  it("a malformed SUPABASE_URL is refused as url_missing, not as an uncaught TypeError", () => {
    expect(() => checkUrlMatchesRef("not a url", TEST_REF)).toThrow(expect.objectContaining({ reason: "url_missing" }));
  });
});
