// Test world only: a provider setting in one mode, with a webhook secret whose name says the same mode (ADR-0078), as checkout requires.
export function providerInMode<S extends object>(name: string, real: S | undefined, mode: "live" | "sandbox") {
  return { route: name, ...real, provider_mode: mode, secret_env: `${name.toUpperCase()}_${mode.toUpperCase()}_WEBHOOK_SECRET` };
}
