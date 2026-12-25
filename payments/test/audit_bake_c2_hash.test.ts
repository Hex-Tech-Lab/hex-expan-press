// AUDIT 2026-10-02 (F6): the launch gate accepts a C2 approval bound to a
// release PDF hash that is no longer products.release_sha256.
import { describe, it, expect, vi, afterEach } from "vitest";
// Existing C2-hash tests assume buyer contact capture is on and sale_contacts is readable (covered in launch_gate_contacts.test.ts).
vi.mock("../src/settings_registry.ts", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../src/settings_registry.ts")>();
  return { ...orig, saleContactsCaptureOn: () => true };
});
import { assertLaunchConsents } from "../src/launch_gate.ts";
import { creatorTermsRow, TERM_BY_OWNER } from "../../web/src/lib/__tests__/support/creator_terms.ts";

const OLD = "a".repeat(64), CURRENT = "b".repeat(64);
const ZERO = "0".repeat(64);
const row = (id: string, kind: string, sha: string | null) =>
  ({ id, kind, decision: "given", product_id: "p1", signed_at: "2026-10-01T00:00:00Z", supersedes: null, document_sha256: sha });

const env = () => {
  vi.stubEnv("SUPABASE_URL", "https://db.invalid");
  vi.stubEnv("SUPABASE_SECRET_KEY", "test");
};
afterEach(() => vi.unstubAllEnvs());

// PostgREST-shaped 200: Content-Range carries the exact total (Prefer: count=exact).
const ok = (body: unknown) => {
  const n = Array.isArray(body) ? body.length : 0;
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-range": n ? `0-${n - 1}/${n}` : "*/0" } });
};

const fullRows = (c2Sha: string | null) => [
  row("1", "C1_data_accuracy", null),
  row("2", "C2_release_approval", c2Sha),
  row("3", "C3_revenue_split", null),
];

const defaultTerms = [creatorTermsRow("cr1", "p1", TERM_BY_OWNER.creator)];

const fetchFor = (
  productsBody: unknown,
  consentsBody: unknown = fullRows(OLD),
  termsBody: unknown = defaultTerms,
) =>
  (async (url: string) => {
    if (String(url).includes("/sale_contacts")) return ok([]);
    const u = String(url);
    if (u.includes("/products")) return ok(productsBody);
    if (u.includes("/creators")) return ok([{ is_house: false }]);
    if (u.includes("/creator_terms")) return ok(termsBody);
    if (u.includes("/rpc/revenue_agreement_state")) return ok("accepted");
    return ok(consentsBody);
  }) as unknown as typeof fetch;

describe("F6 launch gate vs rebuilt release PDF", () => {
  it("blocks launch when the C2 head approved an older release hash", async () => {
    env();
    await expect(assertLaunchConsents("p1", fetchFor([{ id: "p1", release_sha256: CURRENT, creator_id: "cr1" }]))).rejects.toThrow(
      /launch blocked: p1: C2 approved a different release \(approved a{64}, current b{64}\)/,
    );
  });

  it("allows launch when the approved hash matches the current release", async () => {
    env();
    await expect(assertLaunchConsents("p1", fetchFor([{ id: "p1", release_sha256: CURRENT, creator_id: "cr1" }], fullRows(CURRENT)))).resolves.toBeUndefined();
  });

  it("allows uppercase/lowercase hash mismatch to pass (case-insensitive match)", async () => {
    env();
    const upper = (s: string) => s.toUpperCase();
    await expect(
      assertLaunchConsents(
        "p1",
        fetchFor([{ id: "p1", release_sha256: upper(CURRENT), creator_id: "cr1" }], fullRows(upper(CURRENT))),
      ),
    ).resolves.toBeUndefined();
  });

  it("blocks when the product row is missing (empty products response)", async () => {
    env();
    await expect(assertLaunchConsents("p1", fetchFor([], fullRows(CURRENT)))).rejects.toThrow(/launch blocked/);
  });

  it("blocks when the product release_sha256 is all zeros", async () => {
    env();
    await expect(assertLaunchConsents("p1", fetchFor([{ id: "p1", release_sha256: ZERO }], fullRows(CURRENT)))).rejects.toThrow(
      /launch blocked/,
    );
  });

  it("blocks when the product release_sha256 is blank", async () => {
    env();
    await expect(assertLaunchConsents("p1", fetchFor([{ id: "p1", release_sha256: "  " }], fullRows(CURRENT)))).rejects.toThrow(
      /launch blocked/,
    );
  });

  it("blocks when the product release_sha256 is not 64-hex", async () => {
    env();
    await expect(assertLaunchConsents("p1", fetchFor([{ id: "p1", release_sha256: "deadbeef" }], fullRows(CURRENT)))).rejects.toThrow(
      /launch blocked/,
    );
  });

  it("blocks when the C2 head document_sha256 is missing/zero", async () => {
    env();
    await expect(assertLaunchConsents("p1", fetchFor([{ id: "p1", release_sha256: CURRENT, creator_id: "cr1" }], fullRows(null)))).rejects.toThrow(
      /launch blocked/,
    );
    await expect(assertLaunchConsents("p1", fetchFor([{ id: "p1", release_sha256: CURRENT, creator_id: "cr1" }], fullRows(ZERO)))).rejects.toThrow(
      /launch blocked/,
    );
  });

  it("blocks when the products fetch fails (fetch error)", async () => {
    env();
    const fetchImpl = (async (url: string) => {
      if (String(url).includes("/sale_contacts")) return ok([]);
      if (String(url).includes("/products")) throw new Error("ECONNRESET");
      return ok(fullRows(CURRENT));
    }) as unknown as typeof fetch;
    await expect(assertLaunchConsents("p1", fetchImpl)).rejects.toThrow(/launch blocked.*release lookup failed/);
  });

  it("blocks when the products fetch returns a non-200 status", async () => {
    env();
    const fetchImpl = (async (url: string) => {
      if (String(url).includes("/sale_contacts")) return ok([]);
      if (String(url).includes("/products")) return new Response("{}", { status: 500 });
      return ok(fullRows(CURRENT));
    }) as unknown as typeof fetch;
    await expect(assertLaunchConsents("p1", fetchImpl)).rejects.toThrow(/launch blocked.*HTTP 500/);
  });

  it("blocks when the products fetch returns an unparseable body", async () => {
    env();
    const fetchImpl = (async (url: string) => {
      if (String(url).includes("/sale_contacts")) return ok([]);
      if (String(url).includes("/products"))
        return new Response("<html>gateway</html>", { status: 200 });
      return ok(fullRows(CURRENT));
    }) as unknown as typeof fetch;
    await expect(assertLaunchConsents("p1", fetchImpl)).rejects.toThrow(/launch blocked.*unparseable/);
  });
});

describe("F6 launch gate vs a PostgREST-faithful select projection", () => {
  // PostgREST returns only the columns named in `select`; a mock that ignores it hid
  // a gate that could never pass (document_sha256 was never requested).
  const project = (url: string, body: unknown) => {
    const cols = new URL(url).searchParams.get("select")?.split(",");
    if (!cols || !Array.isArray(body)) return body;
    return body.map((r: Record<string, unknown>) => Object.fromEntries(cols.filter((c) => c in r).map((c) => [c, r[c]])));
  };
  const projectingFetch = (productsBody: unknown, consentsBody: unknown, termsBody: unknown = defaultTerms) =>
    (async (url: string) => {
      if (String(url).includes("/sale_contacts")) return ok([]);
      const u = String(url);
      if (u.includes("/rpc/revenue_agreement_state")) return ok("accepted");
      const body = u.includes("/products")
        ? productsBody
        : u.includes("/creators")
          ? [{ is_house: false }]
          : u.includes("/creator_terms")
            ? termsBody
            : consentsBody;
      return ok(project(u, body));
    }) as unknown as typeof fetch;

  it("allows launch when C2 matches the current release, with select honoured", async () => {
    env();
    await expect(
      assertLaunchConsents("p1", projectingFetch([{ id: "p1", release_sha256: CURRENT, creator_id: "cr1" }], fullRows(CURRENT))),
    ).resolves.toBeUndefined();
  });

  it("requests a deterministic consents ordering (signed_at desc, id desc)", async () => {
    env();
    let seenOrder: string | null = null;
    const orderProbeFetch = (async (url: string | URL | Request) => {
      const u = String(url);
      if (u.includes("/sale_contacts")) return ok([]);
      if (u.includes("/products")) return ok([{ id: "p1", release_sha256: CURRENT, creator_id: "cr1" }]);
      if (u.includes("/creators")) return ok([{ is_house: false }]);
      if (u.includes("/creator_terms")) return ok(project(u, defaultTerms));
      if (u.includes("/rpc/revenue_agreement_state")) return ok("accepted");
      seenOrder = new URL(u).searchParams.get("order");
      return ok(project(u, fullRows(CURRENT)));
    }) as unknown as typeof fetch;
    await expect(assertLaunchConsents("p1", orderProbeFetch)).resolves.toBeUndefined();
    expect(seenOrder).toBe("signed_at.desc,id.desc");
  });
});

describe("Sprint 17 parity: creator-wide supersession (matches the checkout route)", () => {
  const PRODUCT = [{ id: "p1", release_sha256: CURRENT, creator_id: "cr1" }];

  it("blocks when the product's C2 was superseded by a same-kind row on ANOTHER product", async () => {
    env();
    const rows = [
      ...fullRows(CURRENT),
      { ...row("9", "C2_release_approval", CURRENT), product_id: "p2", supersedes: "2" },
    ];
    await expect(assertLaunchConsents("p1", fetchFor(PRODUCT, rows))).rejects.toThrow(/missing consent\(s\): C2_release_approval/);
  });

  it("ignores a cross-KIND supersedes pointer (it never supersedes)", async () => {
    env();
    const rows = [...fullRows(CURRENT), { ...row("9", "C3_revenue_split", null), product_id: "p2", supersedes: "2" }];
    await expect(assertLaunchConsents("p1", fetchFor(PRODUCT, rows))).resolves.toBeUndefined();
  });

  it("blocks when the product has no owner", async () => {
    env();
    await expect(
      assertLaunchConsents("p1", fetchFor([{ id: "p1", release_sha256: CURRENT }], fullRows(CURRENT))),
    ).rejects.toThrow(/no owner/);
  });

  it("scopes the consent query to the product owner", async () => {
    env();
    let consentsUrl = "";
    const probe = (async (url: string) => {
      const u = String(url);
      if (u.includes("/sale_contacts")) return ok([]);
      if (u.includes("/products")) return ok(PRODUCT);
      if (u.includes("/creators")) return ok([{ is_house: false }]);
      if (u.includes("/creator_terms")) return ok(defaultTerms);
      if (u.includes("/rpc/revenue_agreement_state")) return ok("accepted");
      consentsUrl = u;
      return ok(fullRows(CURRENT));
    }) as unknown as typeof fetch;
    await assertLaunchConsents("p1", probe);
    expect(new URL(consentsUrl).searchParams.get("creator_id")).toBe("eq.cr1");
  });
});

describe("revenue agreement on a live envelope (migration 20261224210000)", () => {
  // Only the exact text passes: an empty, missing or unexpected answer is never read as a yes.
  it.each([null, "", "Accepted", true, [], ["accepted"], {}])("blocks launch when the check answers %j", async (answer) => {
    env();
    const base = fetchFor([{ id: "p1", release_sha256: CURRENT, creator_id: "cr1" }], fullRows(CURRENT));
    const answering = (async (url: string) => (String(url).includes("/rpc/") ? new Response(JSON.stringify(answer)) : base(url))) as unknown as typeof fetch;
    await expect(assertLaunchConsents("p1", answering)).rejects.toThrow(/launch blocked: p1: (Accepted|revenue agreement \(C3\) could not be checked)$/);
  });

  it("blocks launch when the database does not have the check yet", async () => {
    env();
    const base = fetchFor([{ id: "p1", release_sha256: CURRENT, creator_id: "cr1" }], fullRows(CURRENT));
    const missing = (async (url: string) => (String(url).includes("/rpc/") ? new Response("{}", { status: 404 }) : base(url))) as unknown as typeof fetch;
    await expect(assertLaunchConsents("p1", missing)).rejects.toThrow("launch blocked: p1: revenue agreement lookup HTTP 404");
  });
});

describe("Sprint 17: complete consent history", () => {
  const PRODUCT = [{ id: "p1", release_sha256: CURRENT, creator_id: "cr1" }];
  it.each([
    ["truncated", "0-2/5000"],
    ["missing a count", null],
  ])("blocks when the consent response is %s", async (_label, range) => {
    env();
    const f = (async (url: string) => {
      if (String(url).includes("/sale_contacts")) return ok([]);
      const u = String(url);
      if (u.includes("/products")) return ok(PRODUCT);
      if (u.includes("/creators")) return ok([{ is_house: false }]);
      const headers: Record<string, string> = range ? { "content-range": range } : {};
      return new Response(JSON.stringify(fullRows(CURRENT)), { status: 200, headers });
    }) as unknown as typeof fetch;
    await expect(assertLaunchConsents("p1", f)).rejects.toThrow(/consent history incomplete/);
  });
});
