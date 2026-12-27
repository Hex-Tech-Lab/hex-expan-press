import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import * as Sentry from "@sentry/node";
import { NextRequest } from "next/server";

// PR 206 and 214 reviews: what Sentry receives when the daily deletion fails. Real server config, SDK, route and purge code; only the
// network transport, the signature check and the database answer are replaced. The database answer quotes a buyer's address on purpose.
const sent = vi.hoisted(() => [] as unknown[]);
const answer = vi.hoisted(() => ({ rpc: async (): Promise<unknown> => null }));

vi.mock("@sentry/nextjs", async (importOriginal) => {
  const loaded = await importOriginal<typeof import("@sentry/nextjs") & { default?: typeof import("@sentry/nextjs") }>();
  const actual = loaded.default ?? loaded; // the SDK is CommonJS: its full export list is on default
  const transport = () => ({ send: async (envelope: unknown) => (sent.push(envelope), {}), flush: async () => true });
  return {
    ...actual,
    init: (options: Parameters<typeof actual.init>[0]) =>
      actual.init({ ...options, dsn: "https://key@o1.ingest.sentry.io/1", tracesSampleRate: 1, transport } as typeof options),
  };
});
vi.mock("@upstash/qstash", () => ({
  Receiver: class {
    verify = async () => true;
  },
  SignatureError: class extends Error {},
}));
vi.mock("../../../../../payments/src/supabase_admin", () => ({ getSupabaseAdmin: async () => ({ rpc: () => ({ abortSignal: () => answer.rpc() }) }) }));

// The other steps have their own tests. Without this, they would fail on the small client above and send more reports.
vi.mock("../../../../../payments/src/refund_booking", () => ({ bookMissedRefunds: async () => ({}) }));
vi.mock("../../../../../src/use_cases/billing/clean_up_buyer_copies", () => ({ cleanUpBuyerCopies: async () => ({}) }));

const BUYER = "buyer-sentinel@example.test";
const SIGNATURE = "signature-sentinel";
let server: http.Server;

beforeAll(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  await import("../../../../sentry.server.config");
  const { POST } = await import("../retention-purge/route");
  server = http.createServer((req, res) => {
    const headers = { "upstash-signature": String(req.headers["upstash-signature"]) };
    void POST(new NextRequest(`http://${req.headers.host}${req.url}`, { method: "POST", headers, body: "{}" })).then(async (out) => {
      res.writeHead(out.status);
      res.end(await out.text());
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  await Sentry.close(1000);
});

it.each([
  ["answers with an error", async () => ({ data: null, error: { code: "23505", message: `row of ${BUYER}`, details: BUYER } }), "failed (23505)"],
  ["throws", async () => Promise.reject(new TypeError(`row of ${BUYER}`)), "threw (TypeError)"],
])("sends no buyer address and no signature when the database %s", async (_case, rpc, reported) => {
  sent.length = 0;
  answer.rpc = rpc;
  const { port } = server.address() as AddressInfo;
  const res = await fetch(`http://127.0.0.1:${port}/api/privacy/retention-purge`, { method: "POST", headers: { "upstash-signature": SIGNATURE }, body: "{}" });
  expect(res.status).toBe(500);
  expect(await res.text()).not.toContain(BUYER);
  await vi.waitFor(async () => {
    await Sentry.flush(1000);
    expect(JSON.stringify(sent)).toContain(reported); // the real report was captured
  }, 5000);
  const wire = JSON.stringify(sent);
  expect(wire).toContain('"reason":"retention_purge_failed"');
  // As a tag: the report quotes the lines of code around the fault, and those name the other steps.
  expect(wire).not.toContain('"reason":"refund_check_failed"');
  expect(wire).not.toContain('"reason":"buyer_copies_check_failed"');
  expect(wire).not.toContain(BUYER);
  expect(wire).not.toContain(SIGNATURE);
});
