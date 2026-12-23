// House title exemption at the operator launch gate (founder decision, 2026-11-19). Mirrors launch_block_reason in
// supabase/migrations/20261223200000_creator_split_launch_check.sql and ADR 0100 (private register).
import { describe, it, expect, vi, afterEach } from "vitest";
// House tests assume buyer contact capture is on and sale_contacts is readable (covered in launch_gate_contacts.test.ts).
vi.mock("../src/settings_registry.ts", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../src/settings_registry.ts")>();
  return { ...orig, saleContactsCaptureOn: () => true };
});
import { assertLaunchConsents } from "../src/launch_gate.ts";
import { GLOBAL } from "../src/settings_registry.ts";
import { creatorTermsRow, DEFAULT_TERMS_EFFECTIVE_FROM, TERM_BY_OWNER } from "../../web/src/lib/__tests__/support/creator_terms.ts";

const SHA = "a".repeat(64);
const OTHER = "b".repeat(64);
const HOUSE_CREATOR = "cr-house";
const CREATOR = "cr-creator";

const env = () => {
  vi.stubEnv("SUPABASE_URL", "https://db.invalid");
  vi.stubEnv("SUPABASE_SECRET_KEY", "test");
};
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

// PostgREST-shaped 200: Content-Range carries the exact total (Prefer: count=exact).
const ok = (body: unknown) => {
  const n = Array.isArray(body) ? body.length : 0;
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-range": n ? `0-${n - 1}/${n}` : "*/0" } });
};

// Routes each PostgREST lookup by its table name and records every URL the gate asked for.
function routed(routes: Record<string, unknown>, asked: string[]): typeof fetch {
  return (async (url: string) => {
    const target = String(url);
    asked.push(target);
    if (target.includes("/rest/v1/sale_contacts?")) return ok([]);
    const parsed = new URL(target);
    const table = Object.keys(routes).find((t) => parsed.pathname.endsWith(`/rest/v1/${t}`));
    if (!table) throw new Error(`unexpected lookup ${target}`);
    let rows = routes[table];
    if (table === "creator_terms" && Array.isArray(rows)) {
      const lte = parsed.searchParams.get("effective_from")?.replace(/^lte\./, "");
      const creatorEq = parsed.searchParams.get("creator_id")?.replace(/^eq\./, "");
      const productEq = parsed.searchParams.get("product_id")?.replace(/^eq\./, "");
      rows = rows.filter((row: Record<string, unknown>) => {
        if (creatorEq && row.creator_id !== creatorEq) return false;
        if (productEq && row.product_id !== productEq) return false;
        if (lte && Date.parse(String(row.effective_from)) > Date.parse(lte)) return false;
        return true;
      });
      if (parsed.searchParams.get("order") === "effective_from.desc") {
        rows = [...(rows as Array<Record<string, unknown>>)].sort(
          (a, b) => Date.parse(String(b.effective_from)) - Date.parse(String(a.effective_from)),
        );
      }
      const limit = parsed.searchParams.get("limit");
      if (limit) rows = (rows as unknown[]).slice(0, Number(limit));
    }
    return ok(rows);
  }) as unknown as typeof fetch;
}

const product = (creator: string, release: string | null) => [{ id: "p1", creator_id: creator, release_sha256: release }];

describe("house title launch gate: consents skipped, pinned release required", () => {
  it("a house creator launches with no consents when the release matches its pin and terms match, and never reads consents", async () => {
    env();
    const asked: string[] = [];
    await expect(
      assertLaunchConsents(
        "p1",
        routed(
          {
            products: product(HOUSE_CREATOR, SHA),
            creators: [{ is_house: true }],
            house_release_pins: [{ sha256: SHA }],
            creator_terms: [creatorTermsRow(HOUSE_CREATOR, "p1", TERM_BY_OWNER.house)],
            consents: [],
          },
          asked,
        ),
      ),
    ).resolves.toBeUndefined();
    expect(asked.some((u) => u.includes("/rest/v1/consents?"))).toBe(false);
    expect(asked.some((u) => u.includes("/rest/v1/house_release_pins?product_id=eq.p1"))).toBe(true);
    expect(asked.some((u) => u.includes("/rest/v1/creator_terms?"))).toBe(true);
  });

  it("a house creator with a null, blank, or non-numeric creator_terms value is blocked", async () => {
    env();
    for (const bad of [null, "", "   ", false]) {
      await expect(
        assertLaunchConsents(
          "p1",
          routed(
            {
              products: product(HOUSE_CREATOR, SHA),
              creators: [{ is_house: true }],
              house_release_pins: [{ sha256: SHA }],
              creator_terms: [{ creator_id: HOUSE_CREATOR, product_id: "p1", effective_from: DEFAULT_TERMS_EFFECTIVE_FROM, creator_split_pct: bad }],
            },
            [],
          ),
        ),
      ).rejects.toThrow(/creator terms invalid$/);
    }
  });

  it("a house creator whose release differs from the pin is blocked", async () => {
    env();
    await expect(
      assertLaunchConsents(
        "p1",
        routed({ products: product(HOUSE_CREATOR, OTHER), creators: [{ is_house: true }], house_release_pins: [{ sha256: SHA }], consents: [] }, []),
      ),
    ).rejects.toThrow(/launch blocked: p1: house release hash does not match the pinned release file \(pinned a{64}, current b{64}\)/);
  });

  it("a house creator with no pin row is blocked, never launched on its release hash alone", async () => {
    env();
    await expect(
      assertLaunchConsents("p1", routed({ products: product(HOUSE_CREATOR, SHA), creators: [{ is_house: true }], house_release_pins: [], consents: [] }, [])),
    ).rejects.toThrow(/house release hash does not match the pinned release file \(pinned none/);
  });

  it("a house creator with an invalid release hash is blocked by the existing validity rule", async () => {
    env();
    await expect(
      assertLaunchConsents("p1", routed({ products: product(HOUSE_CREATOR, "0".repeat(64)), creators: [{ is_house: true }], house_release_pins: [{ sha256: SHA }] }, [])),
    ).rejects.toThrow(/product has no valid release_sha256/);
  });
});

describe("creator launch gate keeps the consent requirement (the exemption does not leak)", () => {
  it("a creator with no consents is still blocked, and the pin table is never read", async () => {
    env();
    const asked: string[] = [];
    await expect(
      assertLaunchConsents("p1", routed({ products: product(CREATOR, SHA), creators: [{ is_house: false }], consents: [] }, asked)),
    ).rejects.toThrow(/missing consent\(s\): C1_data_accuracy, C2_release_approval, C3_revenue_split/);
    expect(asked.some((u) => u.includes("/rest/v1/house_release_pins?"))).toBe(false);
  });

  it("a product whose creator row is absent takes the creator path, so the house exemption cannot be reached by omission", async () => {
    env();
    await expect(
      assertLaunchConsents("p1", routed({ products: product(CREATOR, SHA), creators: [], consents: [] }, [])),
    ).rejects.toThrow(/missing consent\(s\)/);
  });
});

describe("creator_terms lead time (TypeScript launch gate only)", () => {
  const NOW = new Date("2026-12-23T12:00:00.000Z");
  const houseRoutes = (rows: unknown[]) => ({
    products: product(HOUSE_CREATOR, SHA),
    creators: [{ is_house: true }],
    house_release_pins: [{ sha256: SHA }],
    creator_terms: rows,
  });

  it("blocks when the active creator_terms row started 1 ms after the lead cutoff", async () => {
    env();
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const leadMs = GLOBAL.payments.creator_terms_lead_minutes * 60_000;
    const tooRecent = new Date(NOW.getTime() - leadMs + 1).toISOString();
    await expect(
      assertLaunchConsents("p1", routed(houseRoutes([creatorTermsRow(HOUSE_CREATOR, "p1", TERM_BY_OWNER.house, tooRecent)]), [])),
    ).rejects.toThrow(/creator terms started too recently$/);
  });

  it("allows when the active creator_terms row started exactly at the lead cutoff", async () => {
    env();
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const leadMs = GLOBAL.payments.creator_terms_lead_minutes * 60_000;
    const atCutoff = new Date(NOW.getTime() - leadMs).toISOString();
    await expect(
      assertLaunchConsents("p1", routed(houseRoutes([creatorTermsRow(HOUSE_CREATOR, "p1", TERM_BY_OWNER.house, atCutoff)]), [])),
    ).resolves.toBeUndefined();
  });

  it("allows when the active creator_terms row started 1 ms before the lead cutoff", async () => {
    env();
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const leadMs = GLOBAL.payments.creator_terms_lead_minutes * 60_000;
    const beforeCutoff = new Date(NOW.getTime() - leadMs - 1).toISOString();
    await expect(
      assertLaunchConsents("p1", routed(houseRoutes([creatorTermsRow(HOUSE_CREATOR, "p1", TERM_BY_OWNER.house, beforeCutoff)]), [])),
    ).resolves.toBeUndefined();
  });

  it("blocks when the row in force now started too recently even if an older row was already in force", async () => {
    env();
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const leadMs = GLOBAL.payments.creator_terms_lead_minutes * 60_000;
    const older = new Date(NOW.getTime() - leadMs * 10).toISOString();
    const recent = new Date(NOW.getTime() - leadMs + 60_000).toISOString();
    await expect(
      assertLaunchConsents(
        "p1",
        routed(
          houseRoutes([
            creatorTermsRow(HOUSE_CREATOR, "p1", TERM_BY_OWNER.house, older),
            creatorTermsRow(HOUSE_CREATOR, "p1", TERM_BY_OWNER.house, recent),
          ]),
          [],
        ),
      ),
    ).rejects.toThrow(/creator terms started too recently$/);
  });

  it("blocks when the active creator_terms row has a missing or unparseable effective_from", async () => {
    env();
    for (const bad of [null, "", "not-a-timestamp"]) {
      await expect(
        assertLaunchConsents(
          "p1",
          routed(houseRoutes([{ creator_id: HOUSE_CREATOR, product_id: "p1", effective_from: bad, creator_split_pct: TERM_BY_OWNER.house }]), []),
        ),
      ).rejects.toThrow(/creator terms invalid$/);
    }
  });

  it("blocks when payments.creator_terms_lead_minutes in settings registry is invalid", async () => {
    env();
    const orig = GLOBAL.payments.creator_terms_lead_minutes;
    GLOBAL.payments.creator_terms_lead_minutes = 0;
    try {
      await expect(
        assertLaunchConsents("p1", routed(houseRoutes([creatorTermsRow(HOUSE_CREATOR, "p1", TERM_BY_OWNER.house)]), [])),
      ).rejects.toThrow(/invalid payments\.creator_terms_lead_minutes in settings registry/);
    } finally {
      GLOBAL.payments.creator_terms_lead_minutes = orig;
    }
  });
});
