// Test world only: a provider setting in one mode, with a webhook secret and API key whose names say the same mode (ADR-0078) and a
// secret value in the environment, as checkout requires. Vitest isolates test files, so the value does not reach another file.
export function providerInMode<S extends { api_key_env?: string }>(name: string, real: S | undefined, mode: "live" | "sandbox") {
  const prefix = `${name.toUpperCase()}_${mode.toUpperCase()}`;
  const secretEnv = `${prefix}_WEBHOOK_SECRET`;
  process.env[secretEnv] ??= "unit-test-webhook-secret";
  if (real?.api_key_env) process.env[`${prefix}_API_KEY`] ??= "unit-test-api-key";
  if (name === "paddle") process.env.PADDLE_ENVIRONMENT = mode === "live" ? "production" : "sandbox";
  return {
    route: name,
    ...real,
    ...(real?.api_key_env ? { api_key_env: `${prefix}_API_KEY` } : {}),
    provider_mode: mode,
    secret_env: secretEnv,
  };
}

/** Test world only: the routing config with every provider's verification passed, as a live sale requires. */
export function everyProviderVerified<T extends { PAYMENT_ROUTING: { kyc_passed: object } }>(actual: T): T {
  const passed = new Proxy(actual.PAYMENT_ROUTING.kyc_passed, { get: () => true });
  return { ...actual, PAYMENT_ROUTING: { ...actual.PAYMENT_ROUTING, kyc_passed: passed } };
}

/** Test world only, for the checkout page: as above, and the routing uses every provider these suites give a rail. */
export function everyProviderRouted<T extends { PAYMENT_ROUTING: { kyc_passed: object; mode: string; distribute: object } }>(actual: T): T {
  const verified = everyProviderVerified(actual);
  const weights = ["whop", "paddle", "creem"].map((provider) => ({ provider, weight: 1 }));
  return { ...verified, PAYMENT_ROUTING: { ...verified.PAYMENT_ROUTING, mode: "distribute", distribute: { weights } } };
}
