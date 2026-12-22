/**
 * The payments_role tag on Sentry events: "sandbox" only when this deployment really runs on its registered sandbox database, so a
 * stale PAYMENTS_SANDBOX_DATABASE_REF on the live project does not mislabel live events. Reads the env directly: the Sentry configs
 * load before, and must not depend on, the settings registry.
 */
export function paymentsRole(env: Record<string, string | undefined> = process.env): "sandbox" | "live" {
  const ref = (env.PAYMENTS_SANDBOX_DATABASE_REF ?? "").trim().toLowerCase();
  const url = env.SUPABASE_URL ?? "";
  return ref !== "" && URL.canParse(url) && new URL(url).hostname === `${ref}.supabase.co` ? "sandbox" : "live";
}
