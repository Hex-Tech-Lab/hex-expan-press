import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as Sentry from "@sentry/node";
import { NextRequest } from "next/server";

// PR 185 review: proves the download token never leaves the process. Real Sentry server config, SDK, reporter and route; only the
// network transport is replaced, so what is asserted is exactly what Sentry would receive, error events and trace spans alike.
type Envelope = [unknown, Array<[{ type: string }, unknown]>];
const sent = vi.hoisted(() => [] as unknown[]);
const initOptions = vi.hoisted(() => [] as Array<{ beforeSend?: unknown; beforeSendSpan?: unknown }>);

vi.mock("@sentry/nextjs", async (importOriginal) => {
  const loaded = await importOriginal<typeof import("@sentry/nextjs") & { default?: typeof import("@sentry/nextjs") }>();
  const actual = loaded.default ?? loaded; // the SDK is CommonJS: its full export list is on default
  const transport = () => ({ send: async (envelope: unknown) => (sent.push(envelope), {}), flush: async () => true });
  return {
    ...actual,
    init: (options: Parameters<typeof actual.init>[0]) => {
      initOptions.push(options as (typeof initOptions)[number]);
      return actual.init({ ...options, dsn: "https://key@o1.ingest.sentry.io/1", tracesSampleRate: 1, transport } as typeof options);
    },
  };
});
vi.mock("../../../../../../payments/src/supabase_admin", () => ({ getSupabaseAdmin: vi.fn(async () => null) }));

const TOKEN = "Tok_en-".padEnd(43, "Z");
let server: http.Server;

beforeAll(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  await import("../../../../../sentry.server.config");
  const { GET } = await import("../route");
  server = http.createServer((req, res) => {
    const url = `http://${req.headers.host}${req.url}`;
    void GET(new NextRequest(url), { params: Promise.resolve({ token: TOKEN }) }).then(async (out) => {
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

describe("download token in what Sentry receives", () => {
  it("is masked in the error event and in the request's trace span", async () => {
    const { port } = server.address() as AddressInfo;
    const link = `http://127.0.0.1:${port}/books/d/${TOKEN}`;
    const res = await fetch(`${link}?email=buyer%40example.com`, { headers: { referer: link } });
    expect(res.status).toBe(500);
    await res.text();

    const types = () => (sent as Envelope[]).flatMap(([, items]) => items.map(([header]) => header.type));
    await vi.waitFor(async () => {
      await Sentry.flush(1000);
      expect(types()).toEqual(expect.arrayContaining(["event", "span"]));
    }, 5000);

    const wire = JSON.stringify(sent);
    expect(wire).toContain("admin_client_unavailable"); // the real report was captured
    expect(wire).toContain("/books/d/[token]"); // and the path was masked, not merely absent
    expect(wire).not.toContain(TOKEN);
    expect(wire).not.toContain("buyer%40example.com"); // nor the query of the address
  });

  it("is masked by both hooks in the server, edge and browser configs", async () => {
    initOptions.length = 0;
    vi.resetModules();
    await import("../../../../../sentry.server.config");
    await import("../../../../../sentry.edge.config");
    await import("../../../../../sentry.client.config");
    expect(initOptions).toHaveLength(3);
    for (const options of initOptions) {
      for (const hook of [options.beforeSend, options.beforeSendSpan]) {
        const sent = (hook as (payload: unknown) => unknown)({ request: { url: `https://expanpress.com/books/d/${"t".repeat(43)}?x=1` } });
        expect(sent).toEqual({ request: { url: "https://expanpress.com/books/d/[token]?x=1" } });
      }
    }
  });
});
