import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const redirectMock = vi.hoisted(() =>
  vi.fn((url: string) => {
    throw new Error(`REDIRECT:${url}`);
  }),
);
vi.mock("next/navigation", () => ({
  redirect: redirectMock,
}));

vi.mock("next/link", () => ({
  default: (props: Record<string, unknown> & { href: string; children?: React.ReactNode }) =>
    React.createElement("a", { href: props.href, className: props.className }, props.children),
}));

const resolveAdminAccessMock = vi.hoisted(() => vi.fn());
const listAdminAuditRowsMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../src/lib/admin", () => ({
  ADMIN_AUDIT_EVENTS: ["MANUAL_REVIEW_REQUIRED_REFUND", "WEBHOOK_503_RETRYING", "WEBHOOK_PROVIDER_SWITCHED_OFF"],
  resolveAdminAccess: resolveAdminAccessMock,
  listAdminAuditRows: listAdminAuditRowsMock,
}));

import AdminDashboardPage from "../page";
import type { AdminAuditRow } from "../../../../src/lib/admin";

function headersOf(html: string): string[] {
  return [...html.matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/g)].map((m) => m[1].trim());
}

function rowCellsOf(html: string): string[][] {
  const tbody = html.match(/<tbody\b[^>]*>([\s\S]*?)<\/tbody>/)?.[1] ?? "";
  return [...tbody.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/g)].map((tr) =>
    [...tr[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g)].map((td) => td[1].trim()),
  );
}

async function renderPage(rows: AdminAuditRow[]): Promise<string> {
  listAdminAuditRowsMock.mockResolvedValueOnce({ rows, page: 1, pageSize: 25, hasMore: false });
  return renderToStaticMarkup(await AdminDashboardPage({ searchParams: Promise.resolve({}) }));
}

describe("AdminDashboardPage", () => {
  beforeEach(() => {
    redirectMock.mockClear();
    resolveAdminAccessMock.mockReset();
    listAdminAuditRowsMock.mockReset();
    resolveAdminAccessMock.mockResolvedValue({ status: "ok", userId: "admin_1" });
  });

  it("renders a Refund ID column with details.refund_id and dashes for missing or empty sale_id/refund_id", async () => {
    const html = await renderPage([
      {
        id: 1,
        at: "2026-12-23T12:00:00.000Z",
        event: "MANUAL_REVIEW_REQUIRED_REFUND",
        details: { provider: "whop", sale_id: "pay_1", refund_id: "rf_1", reason: "amount_mismatch" },
      },
      {
        id: 2,
        at: "2026-12-23T12:01:00.000Z",
        event: "MANUAL_REVIEW_REQUIRED_REFUND",
        details: { provider: "whop", sale_id: "", refund_id: "rf_2", reason: "amount_unverifiable" },
      },
      {
        id: 3,
        at: "2026-12-23T12:02:00.000Z",
        event: "MANUAL_REVIEW_REQUIRED_REFUND",
        details: { provider: "whop", refund_id: "", reason: "refund_not_settled" },
      },
      {
        id: 4,
        at: "2026-12-23T12:03:00.000Z",
        event: "MANUAL_REVIEW_REQUIRED_REFUND",
        details: { provider: "whop", sale_id: "pay_4", reason: "currency_mismatch" },
      },
    ]);

    const headers = headersOf(html);
    expect(headers).toContain("Refund ID");
    const saleIdx = headers.indexOf("Sale ID");
    const refundIdx = headers.indexOf("Refund ID");
    expect(saleIdx).toBeGreaterThanOrEqual(0);
    expect(refundIdx).toBeGreaterThanOrEqual(0);

    const rows = rowCellsOf(html);
    expect(rows).toHaveLength(4);
    expect([rows[0][saleIdx], rows[0][refundIdx]]).toEqual(["pay_1", "rf_1"]);
    expect([rows[1][saleIdx], rows[1][refundIdx]]).toEqual(["—", "rf_2"]);
    expect([rows[2][saleIdx], rows[2][refundIdx]]).toEqual(["—", "—"]);
    expect([rows[3][saleIdx], rows[3][refundIdx]]).toEqual(["pay_4", "—"]);
  });

  it("falls back to saleId/order_id only when earlier candidates are missing or empty", async () => {
    const html = await renderPage([
      {
        id: 5,
        at: "2026-12-23T12:04:00.000Z",
        event: "MANUAL_REVIEW_REQUIRED_REFUND",
        details: { provider: "whop", sale_id: "", saleId: "", order_id: "ord_5", refund_id: "rf_5", reason: "held" },
      },
    ]);

    const headers = headersOf(html);
    const rows = rowCellsOf(html);
    expect([rows[0][headers.indexOf("Sale ID")], rows[0][headers.indexOf("Refund ID")]]).toEqual(["ord_5", "rf_5"]);
  });
});
