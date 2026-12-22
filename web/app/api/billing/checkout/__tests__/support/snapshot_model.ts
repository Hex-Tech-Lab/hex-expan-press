import { isHouse } from "../../../../../../src/lib/house";
import { normalizeSha256, strictActiveConsentKinds, strictChainHead } from "../../../../../../src/lib/consent-chain";
import { productPriceUsd } from "../../../../../../src/lib/product-purchasable";
import { guidSchema } from "../../../../../../src/lib/zod-rules";

/**
 * Test model of public.checkout_snapshot. The route now asks the database function for its product, gate verdict and rails. The
 * suites describe a case as table rows, so this answers the RPC from those rows with the TypeScript gate the route ran before
 * ADR-0079 (consent-chain.ts). payments/test/checkout_snapshot_sql.test.ts holds the SQL itself to the same rules.
 */

type Row = Record<string, unknown>;
type ConsentRow = Parameters<typeof strictActiveConsentKinds>[0][number] & { document_sha256?: string | null };
type DbError = { message: string };
type Answer = { data: unknown; error: DbError | null };
// The fixtures are hand-written PostgREST chains of different shapes, so the model reads them untyped.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type TableClient = { from: (table: string) => any };

const KINDS = ["C1_data_accuracy", "C2_release_approval", "C3_revenue_split"] as const;

class ReadFailure extends Error {}
function rowsOf<T>(result: { data: unknown; error: DbError | null }): T {
  if (result.error) throw new ReadFailure(result.error.message);
  return result.data as T;
}

async function gateOf(db: TableClient, product: Row, house: boolean): Promise<string | null> {
  if (product.checkout_mode !== "live" && product.checkout_mode !== "sandbox") return "not_launched";
  if (productPriceUsd(product.price_usd as string | number | null | undefined) === null) return "product_unpriced";
  const release = normalizeSha256(product.release_sha256);
  if (house) {
    const pin = rowsOf<{ sha256?: unknown } | null>(await db.from("house_release_pins").select("sha256").eq("product_id", product.id).maybeSingle());
    const pinned = normalizeSha256(pin?.sha256);
    return release && pinned && pinned === release ? null : "release_hash_mismatch";
  }
  if (!product.creator_id) return "owner_unresolvable";
  const id = String(product.id);
  const consents = rowsOf<ConsentRow[] | null>(
    await db.from("consents").select("*").eq("creator_id", product.creator_id).in("kind", KINDS),
  ) ?? [];
  const active = strictActiveConsentKinds(consents, id);
  if (!KINDS.every((kind) => active.has(kind))) return "consents_not_active";
  const approved = normalizeSha256(strictChainHead(consents, id, "C2_release_approval")?.document_sha256);
  return release && approved && approved === release ? null : "release_hash_mismatch";
}

async function snapshotOf(db: TableClient, ref: string): Promise<unknown> {
  let product: Row | null;
  if (guidSchema.safeParse(ref).success) {
    product = rowsOf(await db.from("products").select("*").eq("id", ref).maybeSingle());
  } else if (ref.includes("/")) {
    const [handle, slug] = ref.split("/");
    product = rowsOf(await db.from("products").select("*").eq("slug", slug).eq("creators.handle", handle).maybeSingle());
  } else {
    const matches = rowsOf<unknown[] | null>(await db.from("products").select("id").eq("slug", ref).limit(2)) ?? [];
    return { status: matches.length > 1 ? "ambiguous" : matches.length === 1 ? "needs_handle" : "not_found" };
  }
  if (!product) return { status: "not_found" };

  const creator = (product.creators ?? {}) as { handle?: string | null; is_house?: boolean | null };
  const house = isHouse(creator.is_house);
  const reason = await gateOf(db, product, house);
  // As the SQL: a refused product returns no rails and no Paddle price id, and an inactive rail is never returned.
  const rows = reason === null ? rowsOf<unknown[] | null>(await db.from("product_rails").select("*").eq("product_id", product.id).order("weight", { ascending: false })) ?? [] : [];
  const rails = rows.filter((row) => (row as { active?: unknown } | null)?.active !== false);
  return {
    status: "ok",
    product: {
      id: product.id,
      store_product_id: product.store_product_id ?? null,
      checkout_mode: product.checkout_mode ?? null,
      paddle_price_id: reason === null ? product.paddle_price_id ?? null : null,
      price_usd: product.price_usd ?? null,
      creators: { handle: creator.handle ?? null, is_house: house },
    },
    gate: { kind: house ? "house" : "creator", allowed: reason === null, reason },
    rails,
  };
}

/** The checkout database client for a case, or null when the case has none. Any function but checkout_snapshot is refused. */
export function snapshotDb(tables: unknown): { rpc: (fn: string, args: { p_product: string }) => Promise<Answer> } | null {
  if (!tables) return null;
  return {
    rpc: async (fn, args) => {
      if (fn !== "checkout_snapshot") throw new Error(`unexpected rpc ${fn}`);
      try {
        return { data: await snapshotOf(tables as TableClient, args.p_product), error: null };
      } catch (err) {
        if (err instanceof ReadFailure) return { data: null, error: { message: err.message } };
        throw err;
      }
    },
  };
}
