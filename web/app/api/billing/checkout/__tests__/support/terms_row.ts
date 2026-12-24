/**
 * Test support: answers the reads the split resolver makes (payments/src/terms.ts) on top of a test's own admin client, so a
 * checkout fixture has a creator_terms row as a sellable product must. Every other table and query goes to the test's client.
 */
import { splitMatchesOwner } from "../../../../../../../payments/src/terms";

type Row = Record<string, unknown> | null;
type Result = { data: Row; error: { message: string } | null };
type Client = { from: (table: string) => unknown; rpc?: unknown };
type ProductsTable = { select: (cols: string, ...rest: unknown[]) => { eq: (col: string, value: string) => unknown } };

export interface TermsWorld {
  /** Result of the creator_terms read. Defaults to a 50% split, a string as PostgREST returns numeric columns. */
  terms: Result;
  creator: Result;
  product: Result;
  /** Every resolver filter, as [table, column, value], so a test can assert what was asked. */
  filters: Array<[string, string, string]>;
  /** Signals the resolver's queries received. */
  signals: AbortSignal[];
}

export function termsWorld(overrides: Partial<Pick<TermsWorld, "terms" | "creator" | "product">> = {}): TermsWorld {
  return {
    terms: { data: { creator_split_pct: "50.00", effective_from: "2026-01-01T00:00:00Z" }, error: null },
    creator: { data: { id: "creator-row" }, error: null },
    product: { data: { id: "product-row" }, error: null },
    ...overrides,
    filters: [],
    signals: [],
  };
}

/** A terms row that passes the owner-type rule for this kind of owner. */
export function ownerTermsWorld(isHouse: boolean): TermsWorld {
  const value = ["50.00", "0.00"].find((candidate) => splitMatchesOwner(Number(candidate), isHouse));
  return termsWorld({ terms: { data: { creator_split_pct: value }, error: null } });
}

function resolverQuery(world: TermsWorld, table: string, result: Result) {
  const record = (col: string, value: string) => {
    world.filters.push([table, col, value]);
    return query;
  };
  const query = {
    eq: record,
    lte: record,
    order: () => query,
    limit: () => query,
    abortSignal: (signal: AbortSignal) => {
      world.signals.push(signal);
      return query;
    },
    maybeSingle: async () => result,
  };
  return query;
}

/** Wraps a test's admin client. A null client stays null, so the missing-client cases are unchanged. */
export function withTermsRow(client: unknown, world: TermsWorld = termsWorld()): unknown {
  if (client === null || client === undefined) return client;
  const base = client as Client;
  return {
    ...base,
    // The revenue agreement of a sellable book is accepted; a test of that check brings its own rpc.
    rpc: base.rpc ?? (() => ({ abortSignal: async () => ({ data: "accepted", error: null }) })),
    from: (table: string) => {
      if (table === "creators") return { select: () => resolverQuery(world, table, world.creator) };
      if (table === "creator_terms") return { select: () => resolverQuery(world, table, world.terms) };
      if (table !== "products") return base.from(table);
      return {
        select: (cols: string, ...rest: unknown[]) => {
          const own = () => (base.from(table) as ProductsTable).select(cols, ...rest);
          if (cols !== "id") return own();
          // Only the resolver filters on store_product_id; the route's bare-slug check also selects "id".
          return {
            eq: (col: string, value: string) =>
              col === "store_product_id" ? resolverQuery(world, table, world.product).eq(col, value) : own().eq(col, value),
          };
        },
      };
    },
  };
}
