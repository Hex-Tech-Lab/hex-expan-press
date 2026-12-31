import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parsePostBody } from "../checkout-helpers";

afterEach(() => vi.restoreAllMocks());

describe("a body the checkout cannot read", () => {
  it("is answered 400, and the log never repeats the buyer's address from it", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const request = new NextRequest("https://expanpress.com/api/billing/checkout", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"email":"ann@example.com"X}',
    });
    const result = await parsePostBody(request);
    expect(result.ok ? null : result.response.status).toBe(400);
    const line = warn.mock.calls.flat().map(String).join(" ");
    expect(line).toContain("SyntaxError");
    expect(line).not.toContain("example.com");
  });
});
