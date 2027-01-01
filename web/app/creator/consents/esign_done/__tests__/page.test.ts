import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const sentryCaptureMock = vi.hoisted(() => vi.fn());
vi.mock("@sentry/nextjs", () => ({
  captureException: sentryCaptureMock,
}));

vi.mock("next/link", () => ({
  default: (props: Record<string, unknown> & { href: string; children?: React.ReactNode }) =>
    React.createElement("a", { href: props.href, className: props.className }, props.children),
}));

const getPortalSessionMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../../src/lib/supabase-server", () => ({
  getPortalSession: getPortalSessionMock,
}));

const resolveProductMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../../src/lib/creator-product", () => ({
  resolveCreatorProduct: async (...args: unknown[]) => ({ choices: null, scope: "", ...(await resolveProductMock(...args)) }),
}));

const loadCreatorConsentRowsMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../../src/lib/creator-consents", () => ({
  loadCreatorConsentRows: loadCreatorConsentRowsMock,
}));

const readAgreementMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../../src/lib/agreement-in-force", () => ({ readAgreement: readAgreementMock }));

import EsignDonePage from "../page";

const RELEASE_SHA = "a".repeat(64);
/** The sign of a state in which the creator has something to do. */
const ACTION_MARK = 'aria-hidden="true">!</p>';

describe("EsignDonePage", () => {
  beforeEach(() => {
    sentryCaptureMock.mockReset();
    getPortalSessionMock.mockReset();
    resolveProductMock.mockReset();
    loadCreatorConsentRowsMock.mockReset();
    getPortalSessionMock.mockResolvedValue({ supabase: {} });
    resolveProductMock.mockResolvedValue({
      product: { id: "p1", creator_id: "cr1", release_sha256: RELEASE_SHA },
      error: null,
    });
    loadCreatorConsentRowsMock.mockResolvedValue({ rows: [], error: null });
    readAgreementMock.mockReset();
    readAgreementMock.mockImplementation(async (hasC3: boolean) => ({ agreement: hasC3 ? "signed" : "none", error: null }));
  });

  it.each([
    ["one book: that book is read", [{ id: "p1", title: "A", slug: "a" }], 2, "Publishing agreement signed"],
    ["several books: the creator chooses", [{ id: "p1", title: "A", slug: "a" }, { id: "p2", title: "B", slug: "b" }], 1, 'href="/creator/consents/esign_done?product=p2"'],
  ])("an id that did not come back intact, %s", async (_name, choices, reads, text) => {
    resolveProductMock.mockResolvedValueOnce({ product: null, error: null, choices });
    loadCreatorConsentRowsMock.mockResolvedValue({ rows: [{ id: "c3", product_id: "p1", kind: "C3_revenue_split", decision: "given" }], error: null });
    readAgreementMock.mockResolvedValue({ agreement: "signed", error: null });
    const html = renderToStaticMarkup(await EsignDonePage({ searchParams: Promise.resolve({ product: "p1?status=done" }) }));
    expect(html).toContain(text);
    expect(resolveProductMock).toHaveBeenCalledTimes(reads);
    expect(resolveProductMock.mock.calls[0]![2]).toBe("p1?status=done");
    if (reads === 2) expect(resolveProductMock.mock.calls[1]![2]).toBeUndefined();
  });

  it("a signature that is not in force is not shown as a signed agreement", async () => {
    loadCreatorConsentRowsMock.mockResolvedValue({ rows: [{ id: "c3", product_id: "p1", kind: "C3_revenue_split", decision: "given" }], error: null });
    readAgreementMock.mockResolvedValueOnce({ agreement: "not_in_force", error: null });
    const html = renderToStaticMarkup(await EsignDonePage({ searchParams: Promise.resolve({}) }));
    expect(readAgreementMock).toHaveBeenCalledExactlyOnceWith(true, "cr1", "p1");
    expect(html).toContain("not in force yet");
    expect(html).not.toContain("Publishing agreement signed");
    expect(html).not.toContain("✓");
    expect(html).toContain('href="/creator/consents/agreement?product=p1"');
    expect(html).not.toContain("emails you a copy of the signed agreement");
    expect(sentryCaptureMock).not.toHaveBeenCalled();
  });

  it("a failed agreement check is shown as failed and reported once", async () => {
    vi.spyOn(console, "error").mockImplementationOnce(() => {});
    const error = new Error("rule unavailable");
    readAgreementMock.mockResolvedValueOnce({ agreement: "none", error });
    expect(renderToStaticMarkup(await EsignDonePage({ searchParams: Promise.resolve({}) }))).toContain('role="alert"');
    expect(sentryCaptureMock).toHaveBeenCalledExactlyOnceWith(error, { tags: { surface: "esign_done", query: "agreement" } });
  });

  it("a missing session is not reported as an error", async () => {
    getPortalSessionMock.mockResolvedValueOnce(null);
    const html = renderToStaticMarkup(await EsignDonePage({ searchParams: Promise.resolve({}) }));
    expect(html).toContain("Please sign in to see your agreement");
    expect(html).not.toContain("emails you a copy of the signed agreement");
    expect(html).not.toContain('role="alert"');
    expect(sentryCaptureMock).not.toHaveBeenCalled();
  });

  it("an account without a book is told so, and nothing is said about a signature", async () => {
    resolveProductMock.mockResolvedValueOnce({ product: null, error: null });
    const html = renderToStaticMarkup(await EsignDonePage({ searchParams: Promise.resolve({}) }));
    expect(html).toContain("There is no book in this account");
    expect(html).toContain(ACTION_MARK);
    expect(html).not.toContain("emails you a copy of the signed agreement");
    expect(html).not.toContain('role="alert"');
    expect(sentryCaptureMock).not.toHaveBeenCalled();
  });

  it("a creator who comes back signed out is asked to sign in, and nothing is said about the signature", async () => {
    getPortalSessionMock.mockResolvedValue(null);
    const html = renderToStaticMarkup(await EsignDonePage({ searchParams: Promise.resolve({ product: "p1" }) }));
    expect(html).toContain("Please sign in to see your agreement");
    expect(html).toContain('href="/creator/signin"');
    expect(html).toContain(ACTION_MARK);
    expect(html).not.toContain("Finalising your signature");
    expect(html).not.toContain("Publishing agreement signed");
    expect(html).not.toContain("/creator/consents/agreement");
    expect(resolveProductMock).not.toHaveBeenCalled();
  });

  it("renders the pending state when C3 consent has not landed yet", async () => {
    loadCreatorConsentRowsMock.mockResolvedValueOnce({ rows: [], error: null });
    const html = renderToStaticMarkup(await EsignDonePage({ searchParams: Promise.resolve({}) }));
    expect(html).not.toContain(ACTION_MARK);
    expect(html).toContain("Finalising your signature");
    expect(html).not.toContain("emails you a copy of the signed agreement");
    expect(html).not.toContain('role="alert"');
    expect(sentryCaptureMock).not.toHaveBeenCalled();
  });

  it("renders the recorded state when C3 consent is active on the primary product", async () => {
    loadCreatorConsentRowsMock.mockResolvedValueOnce({
      rows: [
        {
          id: "c3_1",
          kind: "C3_revenue_split",
          decision: "given",
          product_id: "p1",
          supersedes: null,
          supersedes_ids: null,
          document_sha256: null,
        },
      ],
      error: null,
    });
    const html = renderToStaticMarkup(await EsignDonePage({ searchParams: Promise.resolve({}) }));
    expect(html).toContain("Publishing agreement signed");
    expect(html).toContain("emails you a copy of the signed agreement");
    expect(html).toContain('href="/creator/consents/agreement?product=p1"');
    expect(sentryCaptureMock).not.toHaveBeenCalled();
  });

  it("renders a read-failed state with reload hint and reports an Error with cause when the products query fails", async () => {
    const productError = { message: "products read timeout", code: "57014" };
    resolveProductMock.mockResolvedValueOnce({ product: null, error: productError });
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const html = renderToStaticMarkup(await EsignDonePage({ searchParams: Promise.resolve({}) }));
      expect(html).not.toContain("Finalising your signature");
      expect(html).toContain('role="alert"');
      expect(html.toLowerCase()).toContain("reload");
      expect(consoleSpy).toHaveBeenCalledWith("[esign_done] products query failed:", "products read timeout");
      expect(sentryCaptureMock).toHaveBeenCalledWith(
        expect.objectContaining({ message: "products read timeout", cause: productError }),
        { tags: { surface: "esign_done", query: "products" } },
      );
      expect(sentryCaptureMock.mock.calls[0]?.[0]).toBeInstanceOf(Error);
    } finally {
      consoleSpy.mockRestore();
    }
  });

  it("renders a read-failed state with reload hint and reports an Error with cause when the consents query fails", async () => {
    const consentsError = { message: "consents permission denied", code: "42501" };
    loadCreatorConsentRowsMock.mockResolvedValueOnce({ rows: [], error: consentsError });
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const html = renderToStaticMarkup(await EsignDonePage({ searchParams: Promise.resolve({}) }));
      expect(html).not.toContain("Finalising your signature");
      expect(html).toContain('role="alert"');
      expect(html.toLowerCase()).toContain("reload");
      expect(consoleSpy).toHaveBeenCalledWith("[esign_done] consents query failed:", "consents permission denied");
      expect(sentryCaptureMock).toHaveBeenCalledWith(
        expect.objectContaining({ message: "consents permission denied", cause: consentsError }),
        { tags: { surface: "esign_done", query: "consents" } },
      );
      expect(sentryCaptureMock.mock.calls[0]?.[0]).toBeInstanceOf(Error);
    } finally {
      consoleSpy.mockRestore();
    }
  });

  it("renders a read-failed state with reload hint and reports an Error with cause when an unexpected error is thrown", async () => {
    const thrown = { message: "session check exploded" };
    getPortalSessionMock.mockRejectedValueOnce(thrown);
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const html = renderToStaticMarkup(await EsignDonePage({ searchParams: Promise.resolve({}) }));
      expect(html).not.toContain("Finalising your signature");
      expect(html).toContain('role="alert"');
      expect(html.toLowerCase()).toContain("reload");
      expect(consoleSpy).toHaveBeenCalledWith("[esign_done] C3 status check failed:", expect.any(Error));
      expect(sentryCaptureMock).toHaveBeenCalledWith(
        expect.objectContaining({ message: "session check exploded", cause: thrown }),
        { tags: { surface: "esign_done", query: "c3" } },
      );
      expect(sentryCaptureMock.mock.calls[0]?.[0]).toBeInstanceOf(Error);
    } finally {
      consoleSpy.mockRestore();
    }
  });
});
