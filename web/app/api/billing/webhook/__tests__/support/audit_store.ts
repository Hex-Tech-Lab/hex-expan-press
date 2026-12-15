// A Supabase client fake for webhook tests that must see a terminal reject recorded (spec D4, C5). The audit row is the
// durable record that lets the route answer 2xx, so an audit write that fails would answer 503 instead. This fake accepts
// every insert and upsert, records it in `store.writes`, and resolves reads to an empty result.
export type AuditWrite = { table: string; row: unknown };
export type AuditStore = { writes: AuditWrite[] };

function emptyQuery(): unknown {
  const result = { data: null, error: null };
  const q: unknown = new Proxy(
    {},
    {
      get: (_target, prop) => {
        if (prop === "then") return (resolve: (v: unknown) => unknown) => Promise.resolve(result).then(resolve);
        if (prop === "maybeSingle" || prop === "single") return async () => result;
        return () => q;
      },
    },
  );
  return q;
}

/** The module shape `vi.mock("@supabase/supabase-js", ...)` must return. */
export function auditOnlySupabaseModule(store: AuditStore) {
  const write = (table: string, row: unknown) => {
    store.writes.push({ table, row });
    return emptyQuery();
  };
  return {
    createClient: () => ({
      from: (table: string) => ({
        insert: (row: unknown) => write(table, row),
        upsert: (row: unknown) => write(table, row),
        update: (row: unknown) => write(table, row),
        select: () => emptyQuery(),
      }),
    }),
  };
}
