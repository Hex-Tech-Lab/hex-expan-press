/** The rows of public.sale_artifacts: one per sale that is owed its own copy (ADR 0104). The table's trigger keeps what was sold and what the mark says. */
import type { SupabaseClient } from "@supabase/supabase-js";
import type { CopyMark, CopyRow, RowWrite } from "./buyer_copy.ts";

const TABLE = "sale_artifacts";
const COLUMNS = "provider, sale_id, product_id, release_path, release_sha256, status, object_key, copy_sha256";
const OPEN = ["pending", "failed"];
/** The codes of the API and of Postgres for a table that is not there. */
const TABLE_MISSING = ["PGRST205", "42P01"];
const NO_MARK: Record<keyof CopyMark, null> = { code: null, key_version: null, placement_pages: null, object_key: null, copy_sha256: null, copy_bytes: null, tier: null };

export type SoldRelease = Pick<CopyRow, "provider" | "sale_id" | "product_id" | "release_path" | "release_sha256">;

export class SaleArtifacts {
  constructor(
    private readonly sb: SupabaseClient,
    private readonly signal: AbortSignal,
  ) {}

  async read(provider: string, saleId: string): Promise<CopyRow | null> {
    const { data, error } = await this.sb.from(TABLE).select(COLUMNS).eq("provider", provider).eq("sale_id", saleId).abortSignal(this.signal).maybeSingle();
    if (error) throw new Error(`sale_artifacts could not be read: ${error.message}`);
    return data as CopyRow | null;
  }

  /** `tableMayBeMissing`: a database without the table has no marked sales. Only while the switch is off: then nothing has to be there. */
  async exists(provider: string, saleId: string, { tableMayBeMissing }: { tableMayBeMissing: boolean }): Promise<boolean> {
    const { data, error } = await this.sb.from(TABLE).select("sale_id").eq("provider", provider).eq("sale_id", saleId).abortSignal(this.signal).maybeSingle();
    if (error && tableMayBeMissing && TABLE_MISSING.includes(error.code)) return false;
    if (error) throw new Error(`sale_artifacts could not be read: ${error.message}`);
    return data !== null;
  }

  /** Writes the row of a sale once. A repeated event changes nothing: the first one pinned the file that was bought. */
  async open(sold: SoldRelease): Promise<void> {
    const { error } = await this.sb.from(TABLE).upsert(sold, { onConflict: "provider,sale_id", ignoreDuplicates: true }).abortSignal(this.signal);
    if (error) throw new Error(`sale_artifacts could not be written: ${error.message}`);
  }

  recordMark(provider: string, saleId: string, mark: CopyMark | null): Promise<RowWrite> {
    return this.change(provider, saleId, mark ?? NO_MARK);
  }

  recordBuilt(provider: string, saleId: string, now: Date): Promise<RowWrite> {
    return this.change(provider, saleId, { status: "built", built_at: now.toISOString(), last_error: null });
  }

  /** `attempts`: how often the job ran for this sale, as the queue counts it. */
  recordFailed(provider: string, saleId: string, code: string, attempts: number): Promise<RowWrite> {
    return this.change(provider, saleId, { status: "failed", last_error: code, attempts });
  }

  /** Only an open row is changed. A row that is built stays as it is, which is what the caller wanted. */
  private async change(provider: string, saleId: string, values: object): Promise<RowWrite> {
    const { data, error } = await this.sb.from(TABLE).update(values).eq("provider", provider).eq("sale_id", saleId).in("status", OPEN).select("sale_id").abortSignal(this.signal);
    if (error) throw new Error(`sale_artifacts could not be changed: ${error.message}`);
    if (data.length === 1) return "ok";
    const row = await this.read(provider, saleId);
    if (row?.status === "purged") return "purged";
    if (row?.status === "built") return "ok";
    throw new Error("sale_artifacts: the row of this sale is missing or changed at the same moment");
  }
}
