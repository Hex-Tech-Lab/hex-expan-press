// The create-attempts migration must not describe a sweeper as if it exists. The sweeper is a planned item (ADR 0074 housekeeping, post-KYC).
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const MIGRATION = fileURLToPath(new URL("../../../../supabase/migrations/20261211120000_esign_create_attempts.sql", import.meta.url));

describe("esign_create_attempts migration: the sweeper is a planned item, not a built one", () => {
  const sql = fs.readFileSync(MIGRATION, "utf8");

  it("does not state that a sweeper reads the pending rows as a present feature", () => {
    expect(sql).not.toMatch(/^-- The sweeper for rows left 'pending'/m);
  });

  it("names the sweeper as a planned item under ADR 0074 housekeeping, after KYC", () => {
    expect(sql).toMatch(/^-- A sweeper for rows left 'pending'[^\n]*is a planned item \(ADR 0074 housekeeping, post-KYC\)/m);
  });
});
