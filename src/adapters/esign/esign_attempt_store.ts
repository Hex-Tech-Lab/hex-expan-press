import { ACTIVE_ATTEMPT_STATUSES, type EsignAttemptStatus, type EsignCreateAttemptStore } from "../../domain/esign/esign_attempt.port.ts";
import { getSupabaseAdmin } from "../../../payments/src/supabase_admin.ts";

/** Table written by supabase/migrations/20261211120000_esign_create_attempts.sql (not applied in this change). */
const TABLE = "esign_create_attempts";

/**
 * Supabase-backed attempt store (service role only; the table denies anon and authenticated).
 * Every write throws on any error: the caller decides what an unrecorded attempt means.
 * Transitions are guarded: markCreated, markNotCreated and markUnresolved only apply to a row that is still 'pending'.
 */
export class SupabaseEsignCreateAttemptStore implements EsignCreateAttemptStore {
  private async client() {
    const supabase = await getSupabaseAdmin();
    // Null means SUPABASE_URL or SUPABASE_SECRET_KEY is unset. Fail closed: the create never reaches the provider.
    if (!supabase) throw new Error("service-role Supabase client unconfigured");
    return supabase;
  }

  async begin(attempt: { attemptId: string; creatorId: string; productId: string; createdAt: string }): Promise<void> {
    const { error } = await (await this.client()).from(TABLE).insert({
      attempt_id: attempt.attemptId,
      creator_id: attempt.creatorId,
      product_id: attempt.productId,
      status: "pending",
      created_at: attempt.createdAt,
    });
    if (error) throw new Error(`esign attempt insert failed (${error.code ?? "no code"}): ${error.message}`);
  }

  async findActiveAttempt(productId: string): Promise<{ attemptId: string; status: EsignAttemptStatus } | null> {
    const { data, error } = await (await this.client())
      .from(TABLE)
      .select("attempt_id, status")
      .eq("product_id", productId)
      .in("status", [...ACTIVE_ATTEMPT_STATUSES])
      .limit(1);
    if (error) throw new Error(`esign active-attempt lookup failed (${error.code ?? "no code"}): ${error.message}`);
    const row = data?.[0];
    if (!row) return null;
    return { attemptId: row.attempt_id as string, status: row.status as EsignAttemptStatus };
  }

  async resetActiveAttempt(attemptId: string, reset: { resetBy: string; resetAt: string }): Promise<void> {
    const { data, error } = await (await this.client())
      .from(TABLE)
      .update({ status: "reset", reset_by: reset.resetBy, reset_at: reset.resetAt, updated_at: new Date().toISOString() })
      .eq("attempt_id", attemptId)
      .in("status", [...ACTIVE_ATTEMPT_STATUSES])
      .select("attempt_id");
    if (error) throw new Error(`esign attempt reset failed (${error.code ?? "no code"}): ${error.message}`);
    if (!data || data.length !== 1) throw new Error(`esign attempt ${attemptId} is not active; reset refused`);
  }

  markCreated(attemptId: string, providerRequestId: string): Promise<void> {
    return this.resolve(attemptId, { status: "created", provider_request_id: providerRequestId, reason: null });
  }

  markNotCreated(attemptId: string, reason: string): Promise<void> {
    return this.resolve(attemptId, { status: "not_created", provider_request_id: null, reason });
  }

  markUnresolved(attemptId: string, reason: string): Promise<void> {
    return this.resolve(attemptId, { status: "unresolved", provider_request_id: null, reason });
  }

  private async resolve(
    attemptId: string,
    fields: { status: string; provider_request_id: string | null; reason: string | null },
  ): Promise<void> {
    const { data, error } = await (await this.client())
      .from(TABLE)
      .update({ ...fields, updated_at: new Date().toISOString() })
      .eq("attempt_id", attemptId)
      .eq("status", "pending")
      .select("attempt_id");
    if (error) throw new Error(`esign attempt update failed (${error.code ?? "no code"}): ${error.message}`);
    // Zero rows means the attempt was not pending: a transition that must not happen is refused, not silently applied.
    if (!data || data.length !== 1) throw new Error(`esign attempt ${attemptId} is not pending; ${fields.status} refused`);
  }
}
