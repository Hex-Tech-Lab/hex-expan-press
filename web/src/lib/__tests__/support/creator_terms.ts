// Shared creator_terms table definition and row fixtures for tests (ADR 0100 (private register)).
export const CREATOR_TERMS_TABLE_SQL = `
  create table public.creator_terms (
    id uuid primary key default gen_random_uuid(),
    creator_id uuid not null references public.creators(id) on delete restrict,
    product_id uuid not null references public.products(id) on delete restrict,
    effective_from timestamptz not null,
    creator_split_pct numeric(5,2) not null check (creator_split_pct between 0 and 100),
    unique (creator_id, product_id, effective_from)
  );
`;

export const TERMS_VALUES = {
  zero: "0.00",
  mid: "50.00",
  max: "100.00",
} as const;

export const TERM_BY_OWNER = {
  house: TERMS_VALUES.zero,
  creator: TERMS_VALUES.mid,
} as const;

export interface CreatorTermsFixtureRow {
  creator_id: string;
  product_id: string;
  effective_from: string;
  creator_split_pct: string;
}

export const DEFAULT_TERMS_EFFECTIVE_FROM = "2026-01-01T00:00:00Z";

export const creatorTermsRow = (
  creatorId: string,
  productId: string,
  value: string,
  effectiveFrom = DEFAULT_TERMS_EFFECTIVE_FROM,
): CreatorTermsFixtureRow => ({
  creator_id: creatorId,
  product_id: productId,
  effective_from: effectiveFrom,
  creator_split_pct: value,
});

interface QueryableDb {
  query: (sql: string, params?: unknown[]) => Promise<unknown>;
}

export const insertCreatorTerms = async (
  db: QueryableDb,
  row: { creatorId: string; productId: string; value: string; effectiveFrom?: string },
): Promise<void> => {
  await db.query(
    "insert into public.creator_terms (creator_id, product_id, effective_from, creator_split_pct) values ($1, $2, $3, $4)",
    [row.creatorId, row.productId, row.effectiveFrom ?? DEFAULT_TERMS_EFFECTIVE_FROM, row.value],
  );
};

/** The agreement PDF recorded for a book, by default with the creator share these tests use (ADR 0118). */
export const addAgreement = (db: QueryableDb, productId: string, sha256: string, share: string = TERM_BY_OWNER.creator): Promise<unknown> =>
  db.query(
    "insert into public.product_agreements (product_id, document_path, document_sha256, document_title, creator_split_pct) values ($1, 'legal-docs/a.pdf', $2, 'Agreement', $3) on conflict do nothing",
    [productId, sha256, share],
  );
