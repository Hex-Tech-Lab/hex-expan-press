import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sentryCaptureMock = vi.hoisted(() => vi.fn());
vi.mock("@sentry/nextjs", () => ({
  captureException: sentryCaptureMock,
}));

vi.mock("next/navigation", () => ({
  redirect: vi.fn((url: string) => {
    throw new Error(`REDIRECT:${url}`);
  }),
}));

const getPortalSessionMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../src/lib/supabase-server", () => ({
  getVerifiedPortalSession: getPortalSessionMock,
}));

const resolvePrimaryProductMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../src/lib/primary-product", () => ({
  resolvePrimaryProduct: resolvePrimaryProductMock,
}));

const loadCreatorConsentRowsMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../src/lib/creator-consents", () => ({
  loadCreatorConsentRows: loadCreatorConsentRowsMock,
}));

const cards = vi.hoisted(() => vi.fn());
vi.mock("../consent-cards", () => ({
  default: (props: unknown) => {
    cards(props);
    return React.createElement("div", null, "consent cards");
  },
}));
const readAgreementMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../src/lib/agreement-in-force", () => ({ readAgreement: readAgreementMock }));
const releaseFileLinkMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../src/lib/release-file", () => ({ releaseFileLink: releaseFileLinkMock }));

import ConsentsPage from "../page";

describe("ConsentsPage query failures", () => {
  let consoleError: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    sentryCaptureMock.mockClear();
    getPortalSessionMock.mockReset();
    resolvePrimaryProductMock.mockReset();
    loadCreatorConsentRowsMock.mockReset();
    getPortalSessionMock.mockResolvedValue({ supabase: {} });
    releaseFileLinkMock.mockReset().mockResolvedValue({ url: "https://files.example.test/x", error: null });
  });

  afterEach(() => {
    consoleError.mockRestore();
  });

  it("a revoked session goes to sign-in before anything is read", async () => {
    getPortalSessionMock.mockResolvedValue(null);
    await expect(ConsentsPage()).rejects.toThrow("REDIRECT:/creator/signin");
    expect(resolvePrimaryProductMock).not.toHaveBeenCalled();
    expect(releaseFileLinkMock).not.toHaveBeenCalled();
  });

  it("reports a products read failure to Sentry as an Error carrying the message", async () => {
    resolvePrimaryProductMock.mockResolvedValueOnce({ product: null, error: { message: "products unavailable" } });
    const html = renderToStaticMarkup(await ConsentsPage());
    expect(html).toContain('role="alert"');
    expect(sentryCaptureMock).toHaveBeenCalledTimes(1);
    const [captured, context] = sentryCaptureMock.mock.calls[0] as [unknown, unknown];
    expect(captured).toBeInstanceOf(Error);
    expect((captured as Error).message).toBe("products unavailable");
    expect(context).toEqual({ tags: { surface: "consents", query: "products" } });
  });

  it("tells a creator without a book that there is nothing to sign yet, and reports no fault", async () => {
    resolvePrimaryProductMock.mockResolvedValueOnce({ product: null, error: null });
    const html = renderToStaticMarkup(await ConsentsPage());
    expect(html).toContain("No consents to sign yet.");
    expect(html).not.toContain("temporary problem");
    expect(loadCreatorConsentRowsMock).not.toHaveBeenCalled();
    expect(sentryCaptureMock).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();
  });

  it.each([
    ["signed", { hasC3: true, agreementNotInForce: false }],
    ["not_in_force", { hasC3: false, agreementNotInForce: true }],
    ["none", { hasC3: false, agreementNotInForce: false }],
  ])("shows the agreement as the database rule says: %s", async (agreement, props) => {
    resolvePrimaryProductMock.mockResolvedValueOnce({ product: { id: "p1", title: "Book", creator_id: "cr1", release_sha256: "a".repeat(64) }, error: null });
    loadCreatorConsentRowsMock.mockResolvedValueOnce({ rows: [], error: null });
    readAgreementMock.mockResolvedValueOnce({ agreement, error: null });
    renderToStaticMarkup(await ConsentsPage());
    expect(cards).toHaveBeenLastCalledWith(expect.objectContaining(props));
    expect(sentryCaptureMock).not.toHaveBeenCalled();
  });

  it.each([
    ["release/My_Book.pdf", "A".repeat(64), { sha256: "a".repeat(64), fileName: "My_Book.pdf", url: "https://files.example.test/x" }],
    ["release/My_Book.pdf", null, null],
    [null, "a".repeat(64), null],
  ])("hands the card the file to approve: %s, %s", async (release_path, release_sha256, release) => {
    resolvePrimaryProductMock.mockResolvedValueOnce({ product: { id: "p1", title: "Book", creator_id: "cr1", release_sha256, release_path }, error: null });
    loadCreatorConsentRowsMock.mockResolvedValueOnce({ rows: [], error: null });
    readAgreementMock.mockResolvedValueOnce({ agreement: "none", error: null });
    renderToStaticMarkup(await ConsentsPage());
    expect(cards).toHaveBeenLastCalledWith(expect.objectContaining({ release }));
  });

  it("still offers the file to approve when its link fails, and reports that once", async () => {
    resolvePrimaryProductMock.mockResolvedValueOnce({ product: { id: "p1", title: "Book", creator_id: "cr1", release_sha256: "a".repeat(64), release_path: "release/My_Book.pdf" }, error: null });
    loadCreatorConsentRowsMock.mockResolvedValueOnce({ rows: [], error: null });
    readAgreementMock.mockResolvedValueOnce({ agreement: "none", error: null });
    const error = new Error("storage down");
    releaseFileLinkMock.mockResolvedValueOnce({ url: null, error });
    renderToStaticMarkup(await ConsentsPage());
    expect(cards).toHaveBeenLastCalledWith(expect.objectContaining({ release: { sha256: "a".repeat(64), fileName: "My_Book.pdf", url: null } }));
    expect(sentryCaptureMock).toHaveBeenCalledExactlyOnceWith(error, { tags: { surface: "consents", query: "release_file_link" } });
  });

  it("shows a notice and reports it when the agreement check fails", async () => {
    resolvePrimaryProductMock.mockResolvedValueOnce({ product: { id: "p1", title: "Book", creator_id: "cr1", release_sha256: "a".repeat(64) }, error: null });
    loadCreatorConsentRowsMock.mockResolvedValueOnce({ rows: [], error: null });
    const error = new Error("rule unavailable");
    readAgreementMock.mockResolvedValueOnce({ agreement: "none", error });
    expect(renderToStaticMarkup(await ConsentsPage())).toContain("load your agreement status");
    expect(sentryCaptureMock).toHaveBeenCalledExactlyOnceWith(error, { tags: { surface: "consents", query: "agreement" } });
  });

  it("reports a consents read failure to Sentry as an Error carrying the message", async () => {
    resolvePrimaryProductMock.mockResolvedValueOnce({
      product: { id: "p1", title: "Book", creator_id: "cr1", release_sha256: "a".repeat(64) },
      error: null,
    });
    loadCreatorConsentRowsMock.mockResolvedValueOnce({ rows: [], error: { message: "consents unavailable" } });
    const html = renderToStaticMarkup(await ConsentsPage());
    expect(html).toContain('role="alert"');
    expect(sentryCaptureMock).toHaveBeenCalledTimes(1);
    const [captured, context] = sentryCaptureMock.mock.calls[0] as [unknown, unknown];
    expect(captured).toBeInstanceOf(Error);
    expect((captured as Error).message).toBe("consents unavailable");
    expect(context).toEqual({ tags: { surface: "consents", query: "consents" } });
  });
});
