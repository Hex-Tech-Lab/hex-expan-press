// Audit F-06: the database accepted any 64-character email_hash, while the application (SaleContactUpsertSchema) requires
// 64 lowercase hex characters. This runs the real migrations on an empty PGlite database and checks that the database
// refuses what the application refuses.
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, expect, it } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.resolve(here, "../../../supabase/migrations");
const SALE_CONTACTS = "20261128120000_sale_contacts.sql";
const HASH_HEX = readdirSync(MIGRATIONS).filter((f) => /sale_contacts.*hash.*hex\.sql$/.test(f)).sort();

let db: PGlite;

async function insert(hash: string) {
  await db.query(
    "insert into public.sale_contacts (provider, sale_id, buyer_email, email_hash) values ($1, $2, $3, $4)",
    ["fungies", `sale-${hash.slice(0, 6)}-${Math.random()}`, "buyer@example.com", hash],
  );
}

beforeEach(async () => {
  db = new PGlite();
  // The migration revokes from anon and authenticated, which an empty PGlite database does not have.
  await db.exec("create role anon nologin; create role authenticated nologin; create role service_role nologin;");
  await db.exec(readFileSync(path.join(MIGRATIONS, SALE_CONTACTS), "utf8"));
  for (const f of HASH_HEX) await db.exec(readFileSync(path.join(MIGRATIONS, f), "utf8"));
}, 60_000);

describe("sale_contacts.email_hash matches the application's contract", () => {
  it("has a migration that adds the hex check", () => {
    expect(HASH_HEX.length).toBe(1);
  });

  it("accepts 64 lowercase hex characters", async () => {
    await expect(insert("a".repeat(64))).resolves.not.toThrow();
  });

  it("refuses 64 uppercase hex characters (the application refuses them)", async () => {
    await expect(insert("A".repeat(64))).rejects.toThrow();
  });

  it("refuses 64 characters that are not hex", async () => {
    await expect(insert("g".repeat(64))).rejects.toThrow();
  });
});
