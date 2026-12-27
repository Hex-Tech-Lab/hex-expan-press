export interface SaleContactRow {
  provider: string;
  sale_id: string;
  buyer_email: string;
  email_hash: string;
}

/** In-memory public.sale_contacts for a mocked Supabase client: the read by provider and sale id, and the insert that never overwrites. */
export function saleContactsTable(rows: SaleContactRow[]) {
  const read = (filters: Partial<Record<string, unknown>>) => {
    const query = {
      eq: (column: string, value: unknown) => read({ ...filters, [column]: value }),
      abortSignal: () => query,
      maybeSingle: async () => ({ data: rows.find((r) => Object.entries(filters).every(([k, v]) => r[k as keyof SaleContactRow] === v)) ?? null, error: null }),
    };
    return query;
  };
  return {
    select: () => read({}),
    upsert: (row: SaleContactRow) => {
      const known = rows.some((r) => r.provider === row.provider && r.sale_id === row.sale_id);
      if (!known) rows.push(row);
      const result = Promise.resolve({ data: known ? [] : [{ sale_id: row.sale_id }], error: null });
      return { select: () => Object.assign(result, { abortSignal: () => result }) };
    },
  };
}

/** public.sale_artifacts of a shop that marks nothing: every read finds no row. */
export const noMarkedSales = () => ({ select: saleContactsTable([]).select });
