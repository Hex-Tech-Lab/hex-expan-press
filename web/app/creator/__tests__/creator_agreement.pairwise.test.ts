import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ verified: vi.fn(), portal: vi.fn(), createEnvelope: vi.fn(), agreementRule: vi.fn() }));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT:${url}`);
  },
  unstable_rethrow: (err: unknown) => {
    if (err instanceof Error && err.message.startsWith("REDIRECT:")) throw err;
  },
  useRouter: () => ({ refresh: vi.fn() }),
}));
vi.mock("../../../src/lib/supabase-server", () => ({ getVerifiedPortalSession: h.verified, getPortalSession: h.portal, clearPortalCookies: vi.fn() }));
vi.mock("../../../../payments/src/supabase_admin", () => ({ getSupabaseAdmin: async () => ({ rpc: h.agreementRule }) }));
vi.mock("../../../../src/use_cases/create_esign_envelope", () => ({ createEsignEnvelopeUseCase: h.createEnvelope }));
vi.mock("../../../src/lib/release-file", () => ({ releaseFileLink: async () => ({ url: "https://files.example.test/x", error: null }) }));

import { startPublisherAgreementAction } from "../dashboard/actions";
import DashboardPage from "../dashboard/page";
import ConsentsPage from "../consents/page";

type Row = Record<"Entry" | "Session" | "Books" | "C1" | "C2" | "Agreement", string>;
const file = (kind: string) => fileURLToPath(new URL(`../../../../docs/testing/pairwise/creator_agreement.${kind}`, import.meta.url));
const rowsText = readFileSync(file("rows.tsv"), "utf8");
const [header, ...lines] = rowsText.trim().split("\n");
const names = header.trim().split("\t");
const rows = lines.map((line) => Object.fromEntries(line.trim().split("\t").map((v, i) => [names[i], v])) as Row);

const CURRENT = "a".repeat(64);
const SIGN_URL = "https://sign.example.test/env_1";
const NOTHING_SIGNED = /Agreement Signed|Agreement executed|>Executed<|Agreement signed ✓/;

/** Answers any chain of filters with the rows of the table that match its eq() calls. */
function clientFor(tables: Record<string, Record<string, unknown>[]>) {
  return {
    from: (table: string) => {
      let found = tables[table] ?? [];
      const query: Record<string, unknown> = {};
      for (const method of ["select", "order", "limit", "range", "in"]) query[method] = () => query;
      query.eq = (column: string, value: unknown) => {
        found = found.filter((row) => row[column] === value);
        return query;
      };
      query.maybeSingle = async () => ({ data: found[0] ?? null, error: null });
      query.then = (resolve: (value: unknown) => unknown) => Promise.resolve({ data: found, error: null }).then(resolve);
      return query;
    },
  };
}

function consent(product_id: string, kind: string, decision = "given", document_sha256: string | null = null) {
  return { id: `${product_id}-${kind}`, creator_id: "cr1", product_id, kind, decision, supersedes: null, supersedes_ids: [], document_sha256 };
}

/** p1 is the book of the row. With several books, p2 is complete and in force, so a mix-up of the two shows. */
function databaseOf(r: Row) {
  const several = r.Books.startsWith("several");
  const book = (id: string) => ({ id, title: `Title ${id}`, creator_id: "cr1", release_sha256: CURRENT, release_path: `release/${id}.pdf` });
  const consents = several
    ? [consent("p2", "C1_data_accuracy"), consent("p2", "C2_release_approval", "given", CURRENT), consent("p2", "C3_revenue_split")]
    : [];
  if (r.C1 !== "missing") consents.push(consent("p1", "C1_data_accuracy", r.C1 === "refused" ? "refused" : "given"));
  if (r.C2 !== "missing") consents.push(consent("p1", "C2_release_approval", r.C2 === "refused" ? "refused" : "given", r.C2 === "older" ? "b".repeat(64) : CURRENT));
  if (r.Agreement !== "none") consents.push(consent("p1", "C3_revenue_split"));
  return clientFor({ products: several ? [book("p1"), book("p2")] : [book("p1")], consents, profiles: [{ user_id: "u1", full_name: "Ada Creator", email: "ada@example.test" }] });
}

const WANTED: Record<string, string | undefined> = { one: undefined, one_foreign_id: "other", several_named: "p1", several_unnamed: undefined, several_foreign_id: "other" };

/** The page's HTML, or the address it sends the creator to. */
async function open(r: Row): Promise<string> {
  const product = WANTED[r.Books];
  try {
    if (r.Entry !== "action") {
      const page = r.Entry === "dashboard" ? DashboardPage : ConsentsPage;
      return renderToStaticMarkup(await page({ searchParams: Promise.resolve({ product }) }));
    }
    const form = new FormData();
    if (product) form.set("productId", product);
    await startPublisherAgreementAction(form);
    return "returned";
  } catch (err) {
    const message = (err as Error).message;
    if (!message.startsWith("REDIRECT:")) throw err;
    return message;
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("NEXT_PUBLIC_SITE_ORIGIN", "https://site.example.test");
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.createEnvelope.mockResolvedValue({ signUrl: SIGN_URL });
});

describe("creator consents and agreement (pairwise, docs/testing/pairwise/creator_agreement.model.txt)", () => {
  it("covers the model", () => {
    expect(rows.length).toBeGreaterThanOrEqual(30);
    expect(rows.some((r) => r.Entry === "action" && mayContract(r))).toBe(true);
  });

  it("the rows are what PICT makes from the model and the seed", () => {
    const made = execFileSync("/usr/local/bin/pict", [file("model.txt"), `/e:${file("seed.tsv")}`], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    expect(made).toBe(rowsText);
  });

  it.each(rows)("$Entry, session $Session, books $Books, C1 $C1, C2 $C2, agreement $Agreement", async (r) => {
    const session = { user: { id: "u1", email: "ada@example.test" }, supabase: databaseOf(r) };
    h.verified.mockResolvedValue(r.Session === "valid" ? session : null);
    h.portal.mockResolvedValue(r.Session === "none" ? null : session);
    h.agreementRule.mockImplementation(async (_name: string, args: { p_product_id: string }) => {
      if (args.p_product_id === "p1" && r.Agreement === "check_fails") return { data: null, error: { message: "rule unavailable" } };
      const inForce = args.p_product_id !== "p1" || r.Agreement === "in_force";
      return { data: inForce ? "accepted" : "revenue agreement (C3) was signed in test mode", error: null };
    });

    const result = await open(r);

    // A contract is made only by the action, for the named book, when C1 and C2 stand for the current release and no agreement is in force.
    const contract = r.Entry === "action" && mayContract(r);
    expect(h.createEnvelope).toHaveBeenCalledTimes(contract ? 1 : 0);
    if (contract) expect(h.createEnvelope.mock.calls[0][0]).toMatchObject({ productId: "p1", userId: "u1" });

    if (!signedIn(r)) return expect(result).toBe("REDIRECT:/creator/signin");
    if (r.Entry === "action") return expect(result).toBe(`REDIRECT:${actionTarget(r)}`);

    if (!bookKnown(r)) {
      expect(result).toContain("Choose a book");
      expect(result).toContain(`href="/creator/${r.Entry}?product=p1"`);
      return expect(result).not.toMatch(NOTHING_SIGNED);
    }
    if (r.Agreement === "check_fails") {
      expect(result).toContain('role="alert"');
      return expect(result).not.toMatch(NOTHING_SIGNED);
    }

    const approved = r.C1 === "given" && r.C2 === "current";
    // "Signed" is said only of an agreement in force. The consents page shows the agreement after C1 and C2.
    const saysSigned = r.Agreement === "in_force" && (r.Entry === "dashboard" || approved);
    expect(NOTHING_SIGNED.test(result)).toBe(saysSigned);
    expect(/Consents and Agreement Signed|Your consents and your agreement are complete/.test(result)).toBe(r.Agreement === "in_force" && approved);
    expect(result.includes("not in force yet")).toBe(r.Agreement === "not_in_force");
    if (r.Entry === "consents") {
      expect(result.includes("Sign Data Accuracy")).toBe(r.C1 !== "given");
      expect(result.includes("Sign Release Approval")).toBe(r.C2 !== "current");
      expect(result.includes("Open the agreement")).toBe(approved && r.Agreement !== "in_force");
    } else {
      expect(result.includes("Read them again")).toBe(approved);
      // Not offered before both consents: the action refuses it then.
      expect(result.includes("Read and sign the agreement")).toBe(r.Agreement === "none" && approved);
    }
  });
});

function signedIn(r: Row): boolean {
  return r.Session === "valid" || (r.Session === "revoked" && r.Entry === "dashboard");
}

function bookKnown(r: Row): boolean {
  return r.Books === "one" || r.Books === "several_named";
}

function mayContract(r: Row): boolean {
  return r.Session === "valid" && bookKnown(r) && r.C1 === "given" && r.C2 === "current" && ["none", "not_in_force"].includes(r.Agreement);
}

function actionTarget(r: Row): string {
  if (!bookKnown(r)) return "/creator/dashboard"; // the picker
  const scope = r.Books === "several_named" ? "?product=p1" : "";
  const failed = (code: string) => `/creator/dashboard${scope ? `${scope}&` : "?"}error=${code}`;
  if (r.C1 !== "given" || r.C2 !== "current") return failed("c2_required");
  if (r.Agreement === "check_fails") return failed("load_failed");
  return r.Agreement === "in_force" ? `/creator/dashboard${scope}` : SIGN_URL;
}
