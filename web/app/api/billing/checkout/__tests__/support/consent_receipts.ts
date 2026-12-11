// Test world only: the public.buyer_consent_receipts table as the checkout route uses it. insert(rows).select("id, consent_kind")
// stores every row sent and returns one id per row, as PostgREST does. `failure` makes the insert return a database error.
// storedReceipts records each insert, in call order, so a test can assert what was written and that it was written first.
export const storedReceipts: Array<Array<Record<string, unknown>>> = [];

export function consentReceiptsTableMock(failure: { message: string } | null = null) {
  return {
    insert: (rows: Array<Record<string, unknown>>) => {
      storedReceipts.push(rows);
      return {
        select: async () =>
          failure
            ? { data: null, error: failure }
            : { data: rows.map((row, index) => ({ id: `rcpt-${index}`, consent_kind: row.consent_kind })), error: null },
      };
    },
  };
}
