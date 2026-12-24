import { onTestFinished, vi } from "vitest";
import { PAYMENT_PROVIDERS } from "../../../../../payments/src/settings_registry.ts";

/** Binds a provider to a webhook secret whose env name carries `mode` (none when undefined), as an operator does in the
 *  registry. The registry entry is restored when the test ends; the env stub is undone by vi.unstubAllEnvs(). */
export function stubCredential(provider: string, mode: "live" | "sandbox" | undefined, secret: string): void {
  const env = `${provider.toUpperCase()}_${mode ? `${mode.toUpperCase()}_` : ""}WEBHOOK_SECRET`;
  vi.stubEnv(env, secret);
  const previous = PAYMENT_PROVIDERS[provider]!;
  PAYMENT_PROVIDERS[provider] = { ...previous, secret_env: env };
  onTestFinished(() => {
    PAYMENT_PROVIDERS[provider] = previous;
  });
}
