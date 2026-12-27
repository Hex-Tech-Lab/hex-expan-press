// Payment routing and provider switches for B2C checkout. Tracked in git and part of the build, so every deploy has it.
// This file is the single source for: which providers are on, which routing mode is active, and the configuration each mode uses.
// B2B (e-sign) settings live in src/config/esign.ts and never appear here.
//
// Phase 1 rules (docs/specs/payment-routing-phase1.md):
// - At most two providers: whop and paddle.
// - Whop is the first provider to go live. Paddle follows after its own KYC.
// - Any routing that uses two providers requires both KYCs to have passed (kyc_passed).
// - Every provider in the catalogue has an explicit enabled boolean. There is no default.
//
// The routing mode is explicit. The mode selects one configuration block below, and only that block is used. Every block is
// written out in full, so the configuration never has to be inferred from what happens to be present.

export const PHASE1_PROVIDERS = ["whop", "paddle"] as const;

export const PAYMENT_PROVIDER_SWITCHES: Record<string, { enabled: boolean }> = {
  whop: { enabled: true },
  paddle: { enabled: false },
  polar: { enabled: false },
  creem: { enabled: false },
  fungies: { enabled: false },
  lemonsqueezy: { enabled: false },
  fastspring: { enabled: false },
  payhip: { enabled: false },
};

export type RoutingMode = "single" | "distribute" | "cascade" | "two_d";

export interface WeightedProvider {
  provider: string;
  weight: number;
}

export interface PaymentRouting {
  // The active mode. Only the block named by this mode is read.
  mode: RoutingMode;
  // single: one primary takes every checkout. The fallback is used only when the primary is marked down.
  single: { primary: string; fallback: string | null };
  // distribute: a weighted split across the listed providers. A provider marked down leaves the split.
  distribute: { weights: WeightedProvider[] };
  // cascade: an ordered list. The first provider in order that is not marked down takes the checkout.
  cascade: { order: string[] };
  // two_d: a weighted split across the first tier, and an ordered cascade behind it for when the whole tier is down.
  two_d: { weights: WeightedProvider[]; cascade: string[] };
  kyc_passed: { whop: boolean; paddle: boolean };
  // How long (ms) a payment provider marked down stays out of rotation. Reserved for the payment health probe, which is not built
  // yet (docs/specs/payment-routing-phase1.md section 5): no payment code reads it at runtime today, and validateRouting checks it so
  // the probe starts from a valid value. The only markProviderDown caller now is e-sign, which uses its own window
  // (ESIGN_CONFIG.breaker_down_ms): payment code never reads e-sign values and e-sign code never reads payment values.
  breaker_down_ms: number;
}

export const PAYMENT_ROUTING: PaymentRouting = {
  mode: "single",
  single: { primary: "whop", fallback: null },
  distribute: { weights: [{ provider: "whop", weight: 100 }] },
  cascade: { order: ["whop"] },
  two_d: { weights: [{ provider: "whop", weight: 100 }], cascade: [] },
  // Whop confirmed our identity check on 27 December 2026. This alone sells nothing: a live sale also needs the deployment's own live
  // provider settings (EXPAN_SETTINGS_PROVIDERS), the live keys, a live rail, and PAYMENTS_LIVE_BOOKING_ENABLED.
  kyc_passed: { whop: true, paddle: false },
  breaker_down_ms: 15 * 60 * 1000,
};
