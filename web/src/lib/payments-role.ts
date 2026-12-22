// PRODUCTION_SUPABASE_REF in payments/src/settings_registry.ts; payments-role.test.ts keeps the two equal.
export const PRODUCTION_REF = "hywqftbcjhfjegypzpzd";

/**
 * The payments_role tag on Sentry events: "sandbox" only when this deployment really runs on its registered sandbox database, so a
 * stale PAYMENTS_SANDBOX_DATABASE_REF on the live project does not mislabel live events. Reads the env directly: the Sentry configs
 * load before, and must not depend on, the settings registry. So the ref must be set as an env var: a deployment that registers it
 * only in payments.sandbox_database_ref is tagged live.
 */
export function paymentsRole(env: Record<string, string | undefined> = process.env): "sandbox" | "live" {
  const ref = (env.PAYMENTS_SANDBOX_DATABASE_REF ?? "").trim().toLowerCase();
  const url = env.SUPABASE_URL ?? "";
  return ref !== "" && ref !== PRODUCTION_REF && URL.canParse(url) && new URL(url).hostname === `${ref}.supabase.co` ? "sandbox" : "live";
}
