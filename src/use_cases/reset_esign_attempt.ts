import { GLOBAL } from "../../payments/src/settings_registry.ts";
import { reportPaymentFault } from "../../payments/src/fault_reporter.ts";
import type { EsignCreateAttemptStore } from "../domain/esign/esign_attempt.port.ts";
import { SupabaseEsignCreateAttemptStore } from "../adapters/esign/esign_attempt_store.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The operator is not on the admin allowlist (settings registry, admin.admin_user_ids). Named ESIGN_RESET_FORBIDDEN. */
export class EsignResetForbiddenError extends Error {
  readonly code = "ESIGN_RESET_FORBIDDEN" as const;

  constructor(message: string) {
    super(message);
    this.name = "EsignResetForbiddenError";
  }
}

export interface ResetEsignAttemptInput {
  /** The attempt to reset, by id (esign_create_attempts.attempt_id). */
  attemptId: string;
  /** The operator performing the reset. Must be on the admin allowlist. */
  operatorUserId: string;
}

export interface ResetEsignAttemptDeps {
  store?: EsignCreateAttemptStore;
  /** Defaults to the registry allowlist. An empty list refuses every operator (fail closed). */
  adminUserIds?: readonly string[];
  /** Clock, for the reset timestamp. Defaults to the current time. */
  now?: () => Date;
}

/**
 * Admin-only manual reset of an active e-sign create attempt (H2). This is the only way past the single-active-attempt guard:
 * nothing resets an attempt automatically. The reset records who performed it and when (UTC, milliseconds), and reports the
 * reset to Sentry as a warning so it is never silent.
 */
export async function resetEsignAttempt(input: ResetEsignAttemptInput, deps: ResetEsignAttemptDeps = {}): Promise<void> {
  if (!UUID_RE.test(input.attemptId)) throw new Error(`resetEsignAttempt: attemptId is not a UUID (${input.attemptId.length} characters)`);
  const allowlist = (deps.adminUserIds ?? GLOBAL.admin.admin_user_ids).map((id) => id.toLowerCase());
  const operator = input.operatorUserId.toLowerCase();
  if (allowlist.length === 0 || !allowlist.includes(operator)) {
    const denied = new EsignResetForbiddenError("resetEsignAttempt: the operator is not on the admin allowlist");
    reportPaymentFault(denied, { area: "esign.reset", tags: { path: "reset_forbidden", provider: "firma" }, extra: { attemptId: input.attemptId } });
    throw denied;
  }
  const store = deps.store ?? new SupabaseEsignCreateAttemptStore();
  const resetAt = (deps.now ?? (() => new Date()))().toISOString();
  await store.resetActiveAttempt(input.attemptId, { resetBy: operator, resetAt });
  reportPaymentFault(new Error(`esign create attempt ${input.attemptId} reset by an operator`), {
    area: "esign.reset",
    level: "warning",
    tags: { path: "attempt_reset", provider: "firma" },
    extra: { attemptId: input.attemptId, resetBy: operator, resetAt },
  });
}
