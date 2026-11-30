// Buyer email fingerprints are keyed (HMAC-SHA256) so a database leak alone cannot confirm an address.
// The expected values below are computed independently with node:crypto, not through hashEmail.
import { afterEach, describe, expect, it } from "vitest";
import { createHash, createHmac } from "node:crypto";
import { EmailHashKeyError, hashEmail } from "../src/provider.ts";

// Matches the test-only key in scripts/qa-intel/vitest.setup.ts. Not a secret.
const KEY = "test-only-email-hash-key-0123456789abcdef";

describe("hashEmail: keyed buyer email fingerprint", () => {
  const saved = process.env.EMAIL_HASH_KEY;
  afterEach(() => {
    if (saved === undefined) delete process.env.EMAIL_HASH_KEY;
    else process.env.EMAIL_HASH_KEY = saved;
  });

  it("equals HMAC-SHA256 of the trimmed, lowercased email under the key", () => {
    process.env.EMAIL_HASH_KEY = KEY;
    expect(hashEmail("  Buyer@Example.com ")).toBe(createHmac("sha256", KEY).update("buyer@example.com").digest("hex"));
  });

  it("is not the plain SHA-256 that anyone holding a candidate address could recompute", () => {
    process.env.EMAIL_HASH_KEY = KEY;
    expect(hashEmail("buyer@example.com")).not.toBe(createHash("sha256").update("buyer@example.com").digest("hex"));
  });

  it("produces a different fingerprint under a different key", () => {
    process.env.EMAIL_HASH_KEY = KEY;
    const a = hashEmail("buyer@example.com");
    process.env.EMAIL_HASH_KEY = "another-test-only-key-0123456789abcdefghij";
    expect(hashEmail("buyer@example.com")).not.toBe(a);
  });

  it("fails loud when the key is missing (no silent fallback to an unkeyed hash)", () => {
    delete process.env.EMAIL_HASH_KEY;
    expect(() => hashEmail("buyer@example.com")).toThrow(EmailHashKeyError);
  });

  it("fails loud when the key is shorter than the registry minimum", () => {
    process.env.EMAIL_HASH_KEY = "too-short";
    expect(() => hashEmail("buyer@example.com")).toThrow(EmailHashKeyError);
  });
});
