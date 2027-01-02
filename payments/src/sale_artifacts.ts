/** The rows of public.sale_artifacts: one per sale that is owed its own copy (ADR 0104). The table's trigger keeps what was sold and what the mark says. */
import type { SupabaseClient } from "@supabase/supabase-js";
import type { BuiltWrite, CopyMark, CopyRow, RowWrite } from "./buyer_copy.ts";
import { dbFault } from "./db_fault.ts";
import { GLOBAL } from "./settings_registry.ts";

/** Days that the row of a buyer's copy, with its hidden code, is kept. At least as long as its file, and as the contact: the code is what leads from a leaked copy to the buyer. */
export const copyRowDays = (settings: Pick<typeof GLOBAL, "watermark" | "retention"> = GLOBAL): number =>
  Math.max(settings.watermark.row_retention_days, settings.watermark.file_retention_days, settings.retention.buyer_contact_days);

const TABLE = "sale_artifacts";
const COLUMNS = "provider, sale_id, product_id, release_path, release_sha256, status, object_key, copy_sha256";
const OPEN = ["pending", "failed"];
/** The codes of the API and of Postgres for a table that is not there. */
const TABLE_MISSING = ["PGRST205", "42P01"];
/** The same for a function. */
const FUNCTION_MISSING = ["PGRST202", "42883"];
/** On a built row until its link is sent, so that a job that is killed between the two leaves a sale the daily check lists. */
export const LINK_NOT_SENT = "link_not_sent";
const NO_MARK: Record<keyof CopyMark, null> = { code: null, key_version: null, placement_pages: null, object_key: null, copy_sha256: null, copy_bytes: null, tier: null };

export type SoldRelease = Pick<CopyRow, "provider" | "sale_id" | "product_id" | "release_path" | "release_sha256">;

/** How far the copy of a sale is, and what went wrong last. */
export interface CopyState {
  status: CopyRow["status"];
  attempts: number;
  last_error: string | null;
}

/** What the daily run has to do, from public.close_buyer_copies. */
export interface CopyChores {
  closed: number;
  rows_deleted: number;
  files: { provider: string; sale_id: string; object_key: string; purged_at: string }[];
  /** "built" is here when its link was not sent. */
  unfinished: { provider: string; sale_id: string; status: "pending" | "failed" | "built"; last_error: string | null; created_at: string }[];
}

export class SaleArtifacts {
  constructor(
    private readonly sb: SupabaseClient,
    private readonly signal: AbortSignal,
  ) {}

  async read(provider: string, saleId: string): Promise<CopyRow | null> {
    const { data, error } = await this.sb.from(TABLE).select(COLUMNS).eq("provider", provider).eq("sale_id", saleId).abortSignal(this.signal).maybeSingle();
    if (error) throw new Error(`sale_artifacts could not be read: ${dbFault(error)}`);
    return data as CopyRow | null;
  }

  /** Null: this sale has no row. `tableMayBeMissing`: a database without the table has no marked sales. Only while the switch is off: then nothing has to be there. */
  async state(provider: string, saleId: string, { tableMayBeMissing }: { tableMayBeMissing: boolean }): Promise<CopyState | null> {
    const { data, error } = await this.sb.from(TABLE).select("status, attempts, last_error").eq("provider", provider).eq("sale_id", saleId).abortSignal(this.signal).maybeSingle();
    if (error && tableMayBeMissing && TABLE_MISSING.includes(error.code)) return null;
    if (error) throw new Error(`sale_artifacts could not be read: ${dbFault(error)}`);
    return data as CopyState | null;
  }

  /** Writes the row of a sale once. A repeated event changes nothing: the first one pinned the file that was bought. */
  async open(sold: SoldRelease): Promise<void> {
    const { error } = await this.sb.from(TABLE).upsert(sold, { onConflict: "provider,sale_id", ignoreDuplicates: true }).abortSignal(this.signal);
    if (error) throw new Error(`sale_artifacts could not be written: ${dbFault(error)}`);
  }

  recordMark(provider: string, saleId: string, mark: CopyMark | null): Promise<RowWrite> {
    return this.change(provider, saleId, mark ?? NO_MARK);
  }

  /** Only while the row still names this copy. Another run of the job can have made its own meanwhile, and then this one is of no use. */
  async recordBuilt(provider: string, saleId: string, objectKey: string, now: Date): Promise<BuiltWrite> {
    const { data, error } = await this.sb
      .from(TABLE)
      .update({ status: "built", built_at: now.toISOString(), last_error: LINK_NOT_SENT })
      .eq("provider", provider)
      .eq("sale_id", saleId)
      .eq("object_key", objectKey)
      .in("status", OPEN)
      .select("sale_id")
      .abortSignal(this.signal);
    if (error) throw new Error(`sale_artifacts could not be changed: ${dbFault(error)}`);
    if (data.length === 1) return "ok";
    const row = await this.read(provider, saleId);
    if (!row) throw new Error("sale_artifacts: the row of this sale is missing");
    if (row.status === "purged") return "purged";
    return row.status === "built" && row.object_key === objectKey ? "ok" : "other_copy";
  }

  /** The buyer has the link, so LINK_NOT_SENT or an earlier fault of sending it is over. */
  async recordSent(provider: string, saleId: string): Promise<void> {
    const { error } = await this.sb.from(TABLE).update({ last_error: null }).eq("provider", provider).eq("sale_id", saleId).eq("status", "built").abortSignal(this.signal);
    if (error) throw new Error(`sale_artifacts could not be changed: ${dbFault(error)}`);
  }

  /** `tries`: how often the queue ran this job. They are added to those of earlier jobs, so that each failed round leaves another count. A copy that is built stays built: only its link was not sent. Once it is sent (last_error null), a late second run writes no fault on it. */
  async recordFailed(provider: string, saleId: string, code: string, tries: number): Promise<RowWrite> {
    const before = await this.state(provider, saleId, { tableMayBeMissing: false });
    const fault = { last_error: code, attempts: (before?.attempts ?? 0) + tries };
    const written = await this.change(provider, saleId, { status: "failed", ...fault });
    if (written === "purged") return written;
    const { error } = await this.sb.from(TABLE).update(fault).eq("provider", provider).eq("sale_id", saleId).eq("status", "built").not("last_error", "is", null).abortSignal(this.signal);
    if (error) throw new Error(`sale_artifacts could not be changed: ${dbFault(error)}`);
    return written;
  }

  /** Null: the database has no such function yet. Allowed only while the switch is off, as in status(). */
  async closeEnded(
    limits: { fileDays: number; rowDays: number; alertMinutes: number; atMost: number },
    now: Date,
    { functionMayBeMissing }: { functionMayBeMissing: boolean },
  ): Promise<CopyChores | null> {
    const { data, error } = await this.sb
      .rpc("close_buyer_copies", {
        // The name is from the time when the file went with the contact (20261227230000_copy_file_time.sql).
        p_contact_days: limits.fileDays,
        p_row_days: limits.rowDays,
        p_alert_minutes: limits.alertMinutes,
        p_now: now.toISOString(),
        p_limit: limits.atMost,
      })
      .abortSignal(this.signal);
    if (error && functionMayBeMissing && FUNCTION_MISSING.includes(error.code)) return null;
    if (error) throw new Error(`close_buyer_copies failed: ${dbFault(error)}`);
    return data as CopyChores;
  }

  /** The file of a closed row is gone for good, so the daily run no longer deletes it. */
  async recordFileDeleted(provider: string, saleId: string, now: Date): Promise<void> {
    const { error } = await this.sb.from(TABLE).update({ object_deleted_at: now.toISOString() }).eq("provider", provider).eq("sale_id", saleId).eq("status", "purged").abortSignal(this.signal);
    if (error) throw new Error(`sale_artifacts could not be changed: ${dbFault(error)}`);
  }

  /** Only an open row is changed. A row that is built stays as it is, which is what the caller wanted. */
  private async change(provider: string, saleId: string, values: object): Promise<RowWrite> {
    const { data, error } = await this.sb.from(TABLE).update(values).eq("provider", provider).eq("sale_id", saleId).in("status", OPEN).select("sale_id").abortSignal(this.signal);
    if (error) throw new Error(`sale_artifacts could not be changed: ${dbFault(error)}`);
    if (data.length === 1) return "ok";
    const row = await this.read(provider, saleId);
    if (row?.status === "purged") return "purged";
    if (row?.status === "built") return "ok";
    throw new Error("sale_artifacts: the row of this sale is missing or changed at the same moment");
  }
}
