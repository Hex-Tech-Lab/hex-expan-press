import { mergeConfig } from "vitest/config";

import base from "./vitest.config";

/**
 * CI coverage gate (audit H6, 2026-12-19). vitest.config.ts holds the founder's target: a 70% project floor and 100% on each
 * money and consent file. On 19 Dec five of those files measured below 100%, so gating CI on the target would fail every PR
 * today. This config gates on a ratchet instead: the 70% floor stays as set, and each file below target is held at its
 * measured level rounded down to a whole point. A PR that lowers any of these metrics below that floor fails; raise these
 * numbers as tests land, never lower them, and drop each override once its file reaches 100%.
 *
 * Measured 19 Dec on main 243f86a4 (lines / statements / branches; functions were 100% on all five):
 *   payments/src/ledger.ts                    99.14 / 99.25 / 96.85
 *   payments/src/webhook_core.ts              98.64 / 97.53 / 98.38
 *   payments/src/delivery.ts                  98.09 / 96.81 / 92.19
 *   web/app/api/billing/webhook/handler.ts    98.71 / 98.85 / 96.26
 *   web/app/api/billing/checkout/route.ts     98.55 / 98.19 / 96.61
 */
const ratchet = (lines: number, statements: number, branches: number) => ({ lines, statements, branches, functions: 100 });

export default mergeConfig(base, {
  test: {
    coverage: {
      thresholds: {
        "payments/src/ledger.ts": ratchet(99, 99, 96),
        "payments/src/webhook_core.ts": ratchet(98, 97, 98),
        "payments/src/delivery.ts": ratchet(98, 96, 92),
        "web/app/api/billing/webhook/handler.ts": ratchet(98, 98, 96),
        "web/app/api/billing/checkout/route.ts": ratchet(98, 98, 96),
      },
    },
  },
});
