-- Audit F-06 (PR #167): public.sale_contacts.email_hash was checked for length only. The application
-- (SaleContactUpsertSchema) requires 64 lowercase hex characters, the same shape as orders.email_hash.
-- This makes the database refuse what the application refuses. Additive: it adds a check and changes no data.
-- Idempotent: the constraint is added only when it is not already present.
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.sale_contacts'::regclass and conname = 'sale_contacts_email_hash_hex'
  ) then
    alter table public.sale_contacts
      add constraint sale_contacts_email_hash_hex check (email_hash ~ '^[0-9a-f]{64}$');
  end if;
end
$$;
