import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sentryCaptureMock = vi.hoisted(() => vi.fn());
vi.mock("@sentry/nextjs", () => ({
  captureException: sentryCaptureMock,
}));

const redirectMock = vi.hoisted(() =>
  vi.fn((url: string) => {
    throw new Error(`REDIRECT:${url}`);
  }),
);
vi.mock("next/navigation", () => ({
  redirect: redirectMock,
}));

const getPortalSessionMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../src/lib/supabase-server", () => ({
  getPortalSession: getPortalSessionMock,
}));

const resolveProductMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../src/lib/creator-product", () => ({
  resolveCreatorProduct: async (...args: unknown[]) => ({ choices: null, scope: "", ...(await resolveProductMock(...args)) }),
}));

const loadCreatorConsentRowsMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../src/lib/creator-consents", () => ({
  loadCreatorConsentRows: loadCreatorConsentRowsMock,
}));

const dashboardClientMock = vi.hoisted(() => vi.fn(() => null));
vi.mock("../dashboard-client", () => ({
  default: dashboardClientMock,
}));

const readAgreementMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../src/lib/agreement-in-force", () => ({ readAgreement: readAgreementMock }));

import DashboardPage from "../page";

const RELEASE_SHA = "a".repeat(64);

type QueryResult = { data?: unknown; error: { message: string } | null };
type Tables = "profiles" | "review_items" | "review_answers";

/** A chainable PostgREST-style builder that resolves to `result` when awaited. */
function query(result: QueryResult) {
  const builder: Record<string, unknown> = {};
  for (const method of ["select", "eq", "in", "order", "limit", "range", "maybeSingle"]) {
    builder[method] = () => builder;
  }
  builder.then = (resolve: (v: QueryResult) => unknown, reject?: (e: unknown) => unknown) =>
    Promise.resolve(result).then(resolve, reject);
  return builder;
}

function supabaseWith(overrides: Partial<Record<Tables, QueryResult>> = {}) {
  const defaults: Record<Tables, QueryResult> = {
    profiles: { data: { full_name: "Ada Creator", email: "ada@creator.test" }, error: null },
    review_items: { data: [], error: null },
    review_answers: { data: [], error: null },
  };
  return {
    from: (table: string) => query({ ...defaults, ...overrides }[table as Tables] ?? { data: [], error: null }),
  };
}

async function renderDashboard(params: { error?: string } = {}): Promise<string> {
  return renderToStaticMarkup(await DashboardPage({ searchParams: Promise.resolve(params) }));
}

describe("DashboardPage", () => {
  let consoleError: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    sentryCaptureMock.mockClear();
    dashboardClientMock.mockClear();
    redirectMock.mockClear();
    getPortalSessionMock.mockReset();
    resolveProductMock.mockReset();
    loadCreatorConsentRowsMock.mockReset();
    getPortalSessionMock.mockResolvedValue({
      user: { id: "u1", email: "creator@creator.test" },
      supabase: supabaseWith(),
    });
    resolveProductMock.mockResolvedValue({
      product: { id: "p1", creator_id: "cr1", release_sha256: RELEASE_SHA },
      error: null,
    });
    loadCreatorConsentRowsMock.mockResolvedValue({ rows: [], error: null });
    readAgreementMock.mockReset();
    readAgreementMock.mockResolvedValue({ agreement: "none", error: null });
  });

  it.each([
    ["signed", { hasC3: true, agreementNotInForce: false }],
    ["not_in_force", { hasC3: false, agreementNotInForce: true }],
  ])("shows the agreement as the database rule says: %s", async (agreement, props) => {
    loadCreatorConsentRowsMock.mockResolvedValueOnce({ rows: [{ id: "c3", product_id: "p1", kind: "C3_revenue_split", decision: "given" }], error: null });
    readAgreementMock.mockResolvedValueOnce({ agreement, error: null });
    await renderDashboard();
    expect(readAgreementMock).toHaveBeenCalledExactlyOnceWith(true, "cr1", "p1");
    const [[given]] = dashboardClientMock.mock.calls as unknown as [[Record<string, unknown>]];
    expect(given).toMatchObject(props);
  });

  it("shows the load error and reports it when the agreement check fails", async () => {
    readAgreementMock.mockResolvedValueOnce({ agreement: "none", error: new Error("rule unavailable") });
    expect(await renderDashboard()).toContain('role="alert"');
    expect(sentryCaptureMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: "rule unavailable" }), { tags: { surface: "dashboard", query: "agreement" } });
  });

  afterEach(() => {
    consoleError.mockRestore();
  });

  it("redirects to sign-in without rendering data when there is no session", async () => {
    getPortalSessionMock.mockResolvedValueOnce(null);
    await expect(renderDashboard()).rejects.toThrow("REDIRECT:/creator/signin");
    expect(dashboardClientMock).not.toHaveBeenCalled();
  });

  it.each([["preparing", "preparing"], ["name_missing", "name_missing"], ["other_signer", "other_signer"], ["email_missing", "email_missing"], ["agreement_missing", "agreement_missing"], ["made_up", undefined]])("passes ?error=%s on as %s", async (error, actionError) => {
    await renderDashboard({ error });
    const [[props]] = dashboardClientMock.mock.calls as unknown as [[{ actionError?: string }]];
    expect(props.actionError).toBe(actionError);
  });

  it("renders the dashboard client and reports nothing to Sentry when every read succeeds", async () => {
    const html = await renderDashboard();
    expect(html).not.toContain('role="alert"');
    expect(dashboardClientMock).toHaveBeenCalledTimes(1);
    expect(sentryCaptureMock).not.toHaveBeenCalled();
  });

  it("counts only the questions the review page serves (anchored) toward progress", async () => {
    getPortalSessionMock.mockResolvedValueOnce({
      user: { id: "u1", email: "creator@creator.test" },
      supabase: supabaseWith({
        review_items: {
          data: [
            { id: "i1", product_id: "p1", code: "A1", anchor: { page: 3 } },
            { id: "i2", product_id: "p1", code: "A2", anchor: null },
            { id: "i3", product_id: "p1", code: "A3", anchor: { touchpoints: [{ page: 5 }] } },
          ],
          error: null,
        },
        review_answers: {
          data: [
            { item_id: "i1", answered_at: "2026-11-18T00:00:00Z" },
            { item_id: "i2", answered_at: "2026-11-18T00:00:00Z" },
          ],
          error: null,
        },
      }),
    });
    await renderDashboard();
    const [props] = (dashboardClientMock.mock.calls as unknown as Array<[{ answersCount: number; answersTarget: number; questionsWithheld: boolean }]>)[0];
    expect(props.questionsWithheld).toBe(false);
    // i2 has no page anchor, so review/page.tsx never shows it: it must not raise the target or count as answered.
    expect(props.answersTarget).toBe(2);
    expect(props.answersCount).toBe(1);
  });

  it.each([
    ["before", "2026-12-31T09:00:00Z", true],
    ["after", "2026-12-31T11:00:00Z", false],
  ])("an answer from %s the signature: the consent counts as signed: %s", async (_when, answered_at, hasC1) => {
    loadCreatorConsentRowsMock.mockResolvedValueOnce({ rows: [{ id: "c1", product_id: "p1", kind: "C1_data_accuracy", decision: "given", signed_at: "2026-12-31T10:00:00Z" }], error: null });
    getPortalSessionMock.mockResolvedValueOnce({
      user: { id: "u1", email: "creator@creator.test" },
      supabase: supabaseWith({
        review_items: { data: [{ id: "i1", product_id: "p1", code: "A1", anchor: { page: 3 } }], error: null },
        review_answers: { data: [{ item_id: "i1", answered_at }], error: null },
      }),
    });
    await renderDashboard();
    expect(dashboardClientMock.mock.calls.flat()[0]).toMatchObject({ answersCount: 1, answersTarget: 1, hasC1 });
  });

  it("shows the load error when the list of questions may be cut", async () => {
    getPortalSessionMock.mockResolvedValueOnce({
      user: { id: "u1", email: "creator@creator.test" },
      supabase: supabaseWith({ review_items: { data: Array.from({ length: 500 }, (_, i) => ({ id: `i${i}`, product_id: "p1", code: `A${i}`, anchor: { page: 1 } })), error: null } }),
    });
    expect(await renderDashboard()).toContain("couldn&#x27;t load your dashboard");
    expect(sentryCaptureMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: expect.stringContaining("may be cut") }), { tags: { surface: "dashboard", query: "review_items" } });
  });

  it("says that the questions are withheld when none of them points to a page", async () => {
    getPortalSessionMock.mockResolvedValueOnce({
      user: { id: "u1", email: "creator@creator.test" },
      supabase: supabaseWith({ review_items: { data: [{ id: "i2", product_id: "p1", code: "A2", anchor: null }], error: null } }),
    });
    await renderDashboard();
    expect(dashboardClientMock).toHaveBeenCalledOnce();
    expect(dashboardClientMock.mock.calls.flat()[0]).toMatchObject({ answersTarget: 0, questionsWithheld: true });
  });

  it("offers the books of a creator with several, but reports a failed profiles read first", async () => {
    const choices = { product: null, error: null, choices: [{ id: "p1", title: "One", slug: "one" }, { id: "p2", title: "Two", slug: "two" }] };
    resolveProductMock.mockResolvedValue(choices);
    expect(await renderDashboard()).toContain('href="/creator/dashboard?product=p2"');
    expect(sentryCaptureMock).not.toHaveBeenCalled();
    getPortalSessionMock.mockResolvedValueOnce({
      user: { id: "u1", email: "creator@creator.test" },
      supabase: supabaseWith({ profiles: { data: null, error: { message: "profiles down" } } }),
    });
    expect(await renderDashboard()).toContain("load your dashboard");
    expect(sentryCaptureMock).toHaveBeenCalledExactlyOnceWith(expect.any(Error), { tags: { surface: "dashboard", query: "profiles" } });
  });

  it("renders the failure UI, never the dashboard, when the profiles read fails", async () => {
    getPortalSessionMock.mockResolvedValueOnce({
      user: { id: "u1", email: "creator@creator.test" },
      supabase: supabaseWith({ profiles: { data: null, error: { message: "permission denied for table profiles" } } }),
    });
    const html = await renderDashboard();
    expect(html).toContain('role="alert"');
    expect(html).toContain("load your dashboard");
    expect(dashboardClientMock).not.toHaveBeenCalled();
    expect(sentryCaptureMock).toHaveBeenCalledTimes(1);
    const [captured, context] = sentryCaptureMock.mock.calls[0] as [unknown, unknown];
    expect(captured).toBeInstanceOf(Error);
    expect((captured as Error).message).toBe("permission denied for table profiles");
    expect(context).toEqual({ tags: { surface: "dashboard", query: "profiles" } });
  });

  it("renders the failure UI and reports the products read when the primary product lookup fails", async () => {
    resolveProductMock.mockResolvedValueOnce({ product: null, error: { message: "products unavailable" } });
    const html = await renderDashboard();
    expect(html).toContain('role="alert"');
    expect(dashboardClientMock).not.toHaveBeenCalled();
    expect(sentryCaptureMock).toHaveBeenCalledTimes(1);
    const [captured, context] = sentryCaptureMock.mock.calls[0] as [unknown, unknown];
    expect(captured).toBeInstanceOf(Error);
    expect((captured as Error).message).toBe("products unavailable");
    expect(context).toEqual({ tags: { surface: "dashboard", query: "products" } });
  });

  it("renders the failure UI and reports the review_items read when it fails", async () => {
    getPortalSessionMock.mockResolvedValueOnce({
      user: { id: "u1", email: "creator@creator.test" },
      supabase: supabaseWith({ review_items: { data: null, error: { message: "review_items timeout" } } }),
    });
    const html = await renderDashboard();
    expect(html).toContain('role="alert"');
    expect(dashboardClientMock).not.toHaveBeenCalled();
    expect(sentryCaptureMock).toHaveBeenCalledTimes(1);
    const [captured, context] = sentryCaptureMock.mock.calls[0] as [unknown, unknown];
    expect(captured).toBeInstanceOf(Error);
    expect((captured as Error).message).toBe("review_items timeout");
    expect(context).toEqual({ tags: { surface: "dashboard", query: "review_items" } });
  });

  it("renders the failure UI and reports the review_answers read when it fails", async () => {
    getPortalSessionMock.mockResolvedValueOnce({
      user: { id: "u1", email: "creator@creator.test" },
      supabase: supabaseWith({
        review_items: { data: [{ id: "i1", product_id: "p1", code: "A1", anchor: { page: 1 } }], error: null },
        review_answers: { data: null, error: { message: "review_answers timeout" } },
      }),
    });
    const html = await renderDashboard();
    expect(html).toContain('role="alert"');
    expect(dashboardClientMock).not.toHaveBeenCalled();
    expect(sentryCaptureMock).toHaveBeenCalledTimes(1);
    const [captured, context] = sentryCaptureMock.mock.calls[0] as [unknown, unknown];
    expect(captured).toBeInstanceOf(Error);
    expect((captured as Error).message).toBe("review_answers timeout");
    expect(context).toEqual({ tags: { surface: "dashboard", query: "review_answers" } });
  });

  it("renders the failure UI and reports the consents read when the consent load fails", async () => {
    loadCreatorConsentRowsMock.mockResolvedValueOnce({ rows: [], error: { message: "consents unavailable" } });
    const html = await renderDashboard();
    expect(html).toContain('role="alert"');
    expect(dashboardClientMock).not.toHaveBeenCalled();
    expect(sentryCaptureMock).toHaveBeenCalledTimes(1);
    const [captured, context] = sentryCaptureMock.mock.calls[0] as [unknown, unknown];
    expect(captured).toBeInstanceOf(Error);
    expect((captured as Error).message).toBe("consents unavailable");
    expect(context).toEqual({ tags: { surface: "dashboard", query: "consents" } });
  });

  it("reports every failed read, not only the first, when several reads fail together", async () => {
    getPortalSessionMock.mockResolvedValueOnce({
      user: { id: "u1", email: "creator@creator.test" },
      supabase: supabaseWith({
        profiles: { data: null, error: { message: "profiles down" } },
        review_items: { data: null, error: { message: "items down" } },
      }),
    });
    loadCreatorConsentRowsMock.mockResolvedValueOnce({ rows: [], error: { message: "consents down" } });
    const html = await renderDashboard();
    expect(html).toContain('role="alert"');
    const queries = sentryCaptureMock.mock.calls.map(
      (call) => (call[1] as { tags: { query: string } }).tags.query,
    );
    expect(queries).toEqual(["profiles", "review_items", "consents"]);
  });
});
