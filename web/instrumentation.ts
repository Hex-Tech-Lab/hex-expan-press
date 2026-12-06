import * as Sentry from "@sentry/nextjs";

export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    await import("./sentry.server.config");
    // Every database target failure reaches Sentry (payments/src/supabase_admin.ts). The payments module reads the registry
    // from disk, so it is loaded here, on the Node runtime only, and not in the edge bundle.
    const [{ setDatabaseTargetReporter }, { SupabaseTargetError }] = await Promise.all([
      import("../payments/src/supabase_admin"),
      import("../payments/src/supabase_target"),
    ]);
    setDatabaseTargetReporter((err) => {
      const reason = err instanceof SupabaseTargetError ? err.reason : "unexpected_error";
      console.error(`[database-target] ${err instanceof Error ? err.message : String(err)}`);
      Sentry.captureException(err, { tags: { surface: "database_target", reason } });
    });
  }
  if (process.env.NEXT_RUNTIME === "edge") {
    await import("./sentry.edge.config");
  }
}

export const onRequestError = Sentry.captureRequestError;
