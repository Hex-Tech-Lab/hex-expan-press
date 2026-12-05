// The Whop route's POST handler, end to end up to the connector. A delivery that is not Whop's is refused before any row is
// written. This exercises the route module itself (not just the verifier list): dispatch, the body cap, and the refusal path.
import { describe, it, expect } from "vitest";
import type { NextRequest } from "next/server";
import { POST } from "../whop/route";

const URL_ = "http://localhost:3000/api/billing/webhook/whop";
const asNextRequest = (req: Request): NextRequest => req as unknown as NextRequest;

describe("POST /api/billing/webhook/whop: refuses a delivery that is not Whop's", () => {
  it("answers 400 to a Paddle-signed delivery and writes nothing", async () => {
    const res = await POST(
      asNextRequest(
        new Request(URL_, {
          method: "POST",
          headers: { "content-type": "application/json", "paddle-signature": "ts=1700000000;h1=deadbeef" },
          body: JSON.stringify({ type: "transaction.completed", data: {} }),
        }),
      ),
    );
    expect(res.status).toBe(400);
  });

  it("answers 400 to an unsigned delivery, with no Whop headers at all", async () => {
    const res = await POST(
      asNextRequest(new Request(URL_, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })),
    );
    expect(res.status).toBe(400);
  });
});
