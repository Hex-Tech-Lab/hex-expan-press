import { expect, vi } from "vitest";

// Fixed test-only key for buyer email fingerprints (payments/src/provider.ts hashEmail). It is not a secret: production
// reads the real key from the environment variable named in GLOBAL.privacy, and the repo never holds that value.
process.env.EMAIL_HASH_KEY ??= "test-only-email-hash-key-0123456789abcdef";

/**
 * Per-suite timeout for the qa-intel engine and contract-auditor tests. Each file builds ts-morph projects, so under
 * parallel load a test can pass the 5000ms default. Scoped by test path: other suites keep the global default.
 */
export const QA_INTEL_TEST_TIMEOUT_MS = 30_000;

const testPath = (expect.getState().testPath ?? "").replace(/\\/g, "/");
if (/\/scripts\/(qa-intel|contract-auditor)\//.test(testPath)) {
  vi.setConfig({ testTimeout: QA_INTEL_TEST_TIMEOUT_MS });
}
