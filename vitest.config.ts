import { defineConfig } from "vitest/config";

import path from "node:path";

export default defineConfig({
  test: {
    include: [
      "payments/test/**/*.test.ts",
      "payments/src/**/*.test.ts",
      "web/src/lib/__tests__/**/*.test.ts",
      "web/app/**/__tests__/**/*.test.ts",
      "src/adapters/**/__tests__/**/*.test.ts",
      "src/use_cases/**/__tests__/**/*.test.ts",
      "src/domain/**/__tests__/**/*.test.ts",
      "src/infrastructure/**/__tests__/**/*.test.ts",
      "src/config/**/__tests__/**/*.test.ts",
      "web/__tests__/**/*.test.ts",
      "scripts/**/__tests__/**/*.test.ts",
    ],
    environment: "node",
    // PGlite cold start in beforeAll exceeded the default hook timeout under full-suite load (observed on 13ef31f7 and this tree).
    // This is the suite-wide hook timeout. Test files must not set their own hook timeouts, because a per-hook value overrides it.
    hookTimeout: 120_000,
    // Suite-wide, like the hook timeout: many tests load their modules inside the first case, and that load counts toward its limit.
    // The 5 s default failed correct tests on a busy machine (26 and 27 Dec 2026). The limit only stops a test that hangs.
    testTimeout: 30_000,
    // tests/setup/providers.setup.ts pins providers.json and global.json to committed fixtures, so no suite reads either file from data/settings.
    setupFiles: ["tests/setup/providers.setup.ts"],
    coverage: {
      // The V8 uncovered-file pass parses every file under the include glob;
      // calibration/fetch-smellycode.sh is a shell script and aborts the report.
      exclude: [
        "**/node_modules/**",
        "**/*.d.ts",
        "**/*.test.ts",
        "**/__tests__/**",
        "**/*.sh",
      ],
      // Founder-approved 2026-11-17: 70% project floor; the money and consent critical path is 100% per file.
      thresholds: {
        lines: 70,
        functions: 70,
        branches: 70,
        statements: 70,
        "payments/src/ledger.ts": { lines: 100, functions: 100, branches: 100, statements: 100 },
        "payments/src/webhook_core.ts": { lines: 100, functions: 100, branches: 100, statements: 100 },
        "payments/src/delivery.ts": { lines: 100, functions: 100, branches: 100, statements: 100 },
        "web/app/api/billing/webhook/handler.ts": { lines: 100, functions: 100, branches: 100, statements: 100 },
        "web/app/api/billing/checkout/route.ts": { lines: 100, functions: 100, branches: 100, statements: 100 },
        "web/src/lib/consent-chain.ts": { lines: 100, functions: 100, branches: 100, statements: 100 },
        "web/src/lib/creator-consents.ts": { lines: 100, functions: 100, branches: 100, statements: 100 },
        "src/domain/governance/consent.port.ts": { lines: 100, functions: 100, branches: 100, statements: 100 },
        "web/app/creator/consents/actions.ts": { lines: 100, functions: 100, branches: 100, statements: 100 },
      },
    },
  },
  resolve: {
    alias: {
      // "server-only" throws outside the react-server condition; stub it for tests.
      "server-only": path.resolve(__dirname, "tests/stubs/server-only.js"),
    },
  },
});
