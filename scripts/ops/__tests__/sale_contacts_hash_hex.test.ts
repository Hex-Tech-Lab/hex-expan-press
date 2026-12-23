// Verifies public.sale_contacts.email_hash enforces 64 lowercase hex characters in the single migration.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const MIGRATION = path.resolve(here, "../../../supabase/migrations/20261223210000_sale_contacts.sql");

let db: PGlite;

async function insert(hash: string) {
  await db.query(
    "insert into public.sale_contacts (provider, sale_id, buyer_email, email_hash) values ($1, $2, $3, $4)",
    ["whop", `sale-${hash.slice(0, 6)}-${Math.random()}`, "buyer@example.com", hash],
  );
}

beforeEach(async () => {
  db = new PGlite();
  await db.exec("create role anon nologin; create role authenticated nologin; create role service_role nologin;");
  // The migration also indexes orders, so the columns it names must exist.
  await db.exec("create table public.orders (email_hash text, event_type text, occurred_at timestamptz);");
  await db.exec(readFileSync(MIGRATION, "utf8"));
});

afterEach(async () => {
  await db.close();
});

describe("sale_contacts.email_hash matches the application's contract", () => {
  it("accepts 64 lowercase hex characters", async () => {
    await expect(insert("a".repeat(64))).resolves.not.toThrow();
  });

  it("refuses 64 uppercase hex characters", async () => {
    await expect(insert("A".repeat(64))).rejects.toThrow();
  });

  it("refuses 64 characters that are not hex", async () => {
    await expect(insert("g".repeat(64))).rejects.toThrow();
  });

  it("refuses shorter strings", async () => {
    await expect(insert("a".repeat(63))).rejects.toThrow();
  });
});
