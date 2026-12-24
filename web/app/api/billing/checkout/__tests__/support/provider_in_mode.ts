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
