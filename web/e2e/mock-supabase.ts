/**
 * Hermetic stand-in for Supabase (auth, PostgREST, storage) and the Firma
 * e-sign API, used only by the Playwright funnel test.
 *
 * The portal talks to Supabase from the SERVER (proxy.ts getUser, Server
 * Components, Server Actions), so page.route() cannot intercept it — Next is
 * started with SUPABASE_URL / FIRMA_API_BASE pointing here instead.
 *
 * In-memory state, throwaway creator + "E2E Test Book" only. Consents are seeded
 * only for the test-only control and no-rail products. GET /__calls lists recorded RPC calls; POST /__reset clears state.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { readFileSync } from "node:fs";
import path from "node:path";
import { E2E } from "./constants";

type Row = Record<string, unknown>;

const USER = {
  id: E2E.userId,
  aud: "authenticated",
  role: "authenticated",
  email: E2E.email,
  app_metadata: { provider: "email" },
  user_metadata: {},
  created_at: "2026-10-01T00:00:00Z",
};

const RELEASE_SHA = "ab".repeat(32);

function seed(): Record<string, Row[]> {
  return {
    profiles: [{ user_id: E2E.userId, full_name: "E2E Creator", email: E2E.email }],
    products: [
      {
        id: E2E.productId,
        creator_id: E2E.creatorId,
        slug: "e2e-test-book",
        title: "E2E Test Book",
        release_path: "e2e/release.pdf",
        release_sha256: RELEASE_SHA,
        created_at: "2026-10-01T00:00:00Z",
      },
      // Test-only: live, unpriced (price_usd null), no product_rails row. Probes the 409 product_unpriced gate.
      {
        id: "7d1f3c2a-9b4e-4f6a-8c1d-2e5b7a9f0a11",
        slug: "e2e_unpriced_book",
        title: "E2E Unpriced Book",
        store_product_id: "prod_e2e_unpriced",
        price_usd: null,
        checkout_mode: "live",
      },
      // Test-only: live, priced at 19.00, no product_rails row, creator set so the route reaches the consent gate.
      {
        id: "7d1f3c2a-9b4e-4f6a-8c1d-2e5b7a9f0a12",
        creator_id: E2E.creatorId,
        release_sha256: RELEASE_SHA,
        slug: "e2e_norail_book",
        title: "E2E No-Rail Book",
        store_product_id: "prod_e2e_norail",
        price_usd: "19.00",
        checkout_mode: "live",
      },
      // Test-only: live, priced at 29.00, active paddle rail, consents seeded. Probes the 302 routable path.
      {
        id: "7d1f3c2a-9b4e-4f6a-8c1d-2e5b7a9f0a13",
        creator_id: E2E.creatorId,
        release_sha256: RELEASE_SHA,
        slug: "e2e_control_book",
        title: "E2E Control Book",
        store_product_id: "prod_e2e_control",
        price_usd: "29.00",
        checkout_mode: "live",
      },
    ],
    review_items: [
      { id: "11111111-0000-4000-8000-000000000001", code: "Q1", kind: "choice", question: "Is the retirement age on p.12 correct?", options: [{ key: "yes", label: "Yes" }, { key: "no", label: "No" }], anchor: { page: 12 }, product_id: E2E.productId },
      { id: "11111111-0000-4000-8000-000000000002", code: "Q2", kind: "choice", question: "Is the savings figure on p.30 correct?", options: [{ key: "yes", label: "Yes" }, { key: "no", label: "No" }], anchor: { page: 30 }, product_id: E2E.productId },
    ],
    review_answers: [],
    // Test-only: C1/C2/C3 "given" for the no-rail and control products under E2E.creatorId. C2 hash = release hash.
    consents: [
      ...["7d1f3c2a-9b4e-4f6a-8c1d-2e5b7a9f0a12", "7d1f3c2a-9b4e-4f6a-8c1d-2e5b7a9f0a13"].flatMap((productId, i) =>
        (["C1_data_accuracy", "C2_release_approval", "C3_revenue_split"] as const).map((kind, j) => ({
          id: `22222222-0000-4000-8000-00000000000${i * 3 + j + 1}`,
          creator_id: E2E.creatorId,
          product_id: productId,
          kind,
          decision: "given",
          document_sha256: kind === "C2_release_approval" ? RELEASE_SHA : null,
          signed_at: "2026-10-01T00:00:00Z",
          supersedes: null,
        })),
      ),
    ],
    creators: [
      {
        handle: "retirearly500k",
        display_name: "Retire Early 500k",
        platform_handles: null,
        bio: "Retire early playbook",
        photo: null,
        products: [
          {
            id: "57596c19-c550-4bde-b17a-e87b86d005c5",
            store_product_id: "prod_retire_500k",
            slug: "500k_playbook",
            title: "You Don't Need a Million Dollars to Retire",
            price_usd: "39.00",
            currency: "USD",
            working_note: null,
            description: "How I Retired at 59 on $548,000 — my real numbers, five years in.",
            disclaimers: [],
            checkout_mode: "gated",
            book_registry: "books/duane.json",
            inside: [{ label: "Chapter 1", text: "You Don't Need a Million Dollars" }],
          },
        ],
      },
      {
        handle: E2E.liveCreatorHandle,
        display_name: "E2E Live Creator",
        platform_handles: null,
        bio: "Fixture creator with one live book, for the B2C confinement test.",
        photo: null,
        products: [
          {
            id: E2E.liveProductId,
            store_product_id: "prod_e2e_live",
            slug: E2E.liveProductSlug,
            title: "E2E Live Book",
            price_usd: "29",
            currency: "USD",
            working_note: null,
            description: "A fixture book for the B2C confinement test.",
            disclaimers: [],
            checkout_mode: "live",
            book_registry: null,
            inside: [{ label: "Chapter 1", text: "Fixture content" }],
          },
        ],
      },
      {
        handle: "expanpress_house",
        display_name: "ExpanPress",
        platform_handles: null,
        bio: "ExpanPress house publications and sample chapters.",
        photo: null,
        is_house: true,
        products: [
          {
            id: "33333333-0000-4000-8000-000000000001",
            store_product_id: "house_sample_the_quiet_workshop_v1",
            slug: "sample_the_quiet_workshop",
            title: "The Quiet Workshop (Sample)",
            price_usd: "9.00",
            currency: "USD",
            working_note: null,
            description: "Sample: Chapter 1, \"Setting Up the Bench\", of a 12-project book in progress.",
            disclaimers: [],
            checkout_mode: "gated",
            book_registry: "books/sample_the_quiet_workshop.json",
            inside: [{ label: "Chapter 1", text: "Setting Up the Bench — choosing a corner, good light, and a starter kit." }],
          },
        ],
      },
    ],
    system_config: [
      { key: "site.origin", value: "https://expanpress.com" },
    ],
    product_rails: [
      { product_id: E2E.liveProductId, provider: "paddle", weight: 100, checkout_url: "https://buy.paddle.com/e2e-live", active: true },
      // Test-only: the control product's only rail. The no-rail product (0a12) deliberately has none.
      { product_id: "7d1f3c2a-9b4e-4f6a-8c1d-2e5b7a9f0a13", provider: "paddle", weight: 100, checkout_url: "https://buy.paddle.com/e2e-control", active: true },
    ],
  };
}

let db = seed();
let calls: { fn: string; args: Row }[] = [];

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(body === undefined ? "" : JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/** A product with its `product_rails` foreign-key embed, as PostgREST returns `products(..., product_rails(...))`.
 * A product with no rail row gets an empty array, the same as PostgREST. */
function withRails(product: Row): Row {
  const rails = (db.product_rails ?? [])
    .filter((r) => r.product_id === product.id)
    .map((r) => ({ provider: r.provider, weight: r.weight, checkout_url: r.checkout_url, active: r.active }));
  return { ...product, product_rails: rails };
}

/** The `products` table as PostgREST serves it. Fixture live products are nested under their creator (creators[].products),
 * so each is also exposed as a flat row with its many-to-one `creators` object, the shape the checkout lookup embeds. */
function productRows(): Row[] {
  const nested = (db.creators ?? []).flatMap((c) =>
    (Array.isArray(c.products) ? (c.products as Row[]) : []).map((p) => withRails({ ...p, creators: { handle: c.handle, display_name: c.display_name } })),
  );
  return [...(db.products ?? []).map(withRails), ...nested];
}

/** The `creators` table with each nested `products` array carrying its `product_rails` embed (creators select products(...)). */
function creatorRows(): Row[] {
  return (db.creators ?? []).map((c) => ({
    ...c,
    products: Array.isArray(c.products) ? (c.products as Row[]).map(withRails) : c.products,
  }));
}

/** Minimal PostgREST: `col=eq.value` filters, `limit`; order/select ignored.
 * Embedded filters (`relation.col=op.value`, where `relation` is an array on the parent rows) filter the embedded
 * rows. An inner embed (`relation!inner(` in select) also drops a parent left with no embedded row. Only eq, neq and
 * not.is.null are modelled, the operators the storefront uses; other operators are ignored, as at top level. */
function query(table: string, params: URLSearchParams): Row[] {
  let rows = table === "products" ? productRows() : table === "creators" ? creatorRows() : (db[table] ?? []);
  const select = params.get("select") ?? "";
  const embedded = new Map<string, Array<{ col: string; test: (x: unknown) => boolean }>>();
  for (const [k, value] of params) {
    if (["select", "order", "limit", "offset"].includes(k)) continue;
    const dot = k.indexOf(".");
    const relation = dot > 0 ? k.split(".", 1)[0] : "";
    if (relation && rows.some((r) => Array.isArray(r[relation]))) {
      const test = embeddedTest(value);
      if (test) embedded.set(relation, [...(embedded.get(relation) ?? []), { col: k.slice(dot + 1), test }]);
      continue;
    }
    rows = applyTopLevelFilter(rows, k, value);
  }
  for (const [relation, conds] of embedded) {
    const inner = select.includes(`${relation}!inner(`);
    rows = rows.flatMap((r) => {
      const children = Array.isArray(r[relation]) ? (r[relation] as Row[]) : [];
      const kept = children.filter((c) => conds.every((cond) => cond.test(c[cond.col])));
      if (inner && kept.length === 0) return [];
      return [{ ...r, [relation]: kept }];
    });
  }
  // PostgREST paging: `offset` skips rows, `limit` caps the page (supabase-js `.range()` sends both).
  const offset = Number(params.get("offset") ?? 0);
  const limit = params.get("limit");
  const from = rows.slice(offset);
  return limit ? from.slice(0, Number(limit)) : from;
}

/** One top-level PostgREST filter (`column=op.value`). Modelled operators: eq, in, lt, gte (ISO timestamps and strings
 * compare lexically, which orders them correctly here) and not.is.null. Others are ignored, as before. */
function applyTopLevelFilter(rows: Row[], column: string, value: string): Row[] {
  if (value.startsWith("eq.")) return rows.filter((r) => String(r[column]) === value.slice(3));
  if (value.startsWith("lt.")) return rows.filter((r) => typeof r[column] === "string" && (r[column] as string) < value.slice(3));
  if (value.startsWith("gte.")) return rows.filter((r) => typeof r[column] === "string" && (r[column] as string) >= value.slice(4));
  if (value === "not.is.null") return rows.filter((r) => r[column] !== null && r[column] !== undefined);
  if (value.startsWith("in.(") && value.endsWith(")")) {
    const items = value.slice(4, -1).split(",").map((s) => s.trim().replace(/^"|"$/g, ""));
    return rows.filter((r) => items.includes(String(r[column])));
  }
  return rows;
}

/** The rows a write (DELETE or PATCH) addresses: every top-level filter applied to the raw table. */
function matchWrite(table: string, params: URLSearchParams): Row[] {
  let rows = db[table] ?? [];
  for (const [k, value] of params) {
    if (["select", "order", "limit", "offset"].includes(k)) continue;
    rows = applyTopLevelFilter(rows, k, value);
  }
  return rows;
}

/** Test-only fault injection: the next write to `table` fails with 500, as a store fault would. */
let failNextWrite: { table: string; method: string } | null = null;

function embeddedTest(value: string): ((x: unknown) => boolean) | null {
  if (value.startsWith("eq.")) {
    const want = value.slice(3);
    return (x) => String(x) === want;
  }
  if (value.startsWith("neq.")) {
    const want = value.slice(4);
    return (x) => String(x) !== want;
  }
  if (value.startsWith("in.(") && value.endsWith(")")) {
    const items = value
      .slice(4, -1)
      .split(",")
      .map((s) => s.trim().replace(/^"|"$/g, ""));
    return (x) => items.includes(String(x));
  }
  if (value === "not.is.null") return (x) => x !== null && x !== undefined;
  return null;
}

function rpc(fn: string, args: Row): { status: number; body: unknown } {
  calls.push({ fn, args });
  if (fn === "submit_review_answer") {
    db.review_answers.unshift({ item_id: args.item_id, choice: args.choice, free_text: args.free_text, answered_at: new Date().toISOString() });
    return { status: 200, body: null };
  }
  if (fn === "submit_consent") {
    const id = crypto.randomUUID();
    const prev = db.consents.find((c) => c.product_id === args.p_product_id && c.kind === args.p_kind);
    // As the real submit_consent: the consent carries its product's creator, which the consent loader filters on.
    const owner = db.products.find((p) => p.id === args.p_product_id);
    db.consents.unshift({
      id,
      creator_id: owner?.creator_id ?? null,
      document_sha256: args.p_document_sha256 ?? null,
      product_id: args.p_product_id,
      kind: args.p_kind,
      decision: args.p_decision,
      signed_at: new Date().toISOString(),
      supersedes: prev?.id ?? null,
    });
    return { status: 200, body: id };
  }
  return { status: 404, body: { message: `unknown rpc ${fn}` } };
}

const handle = async (req: IncomingMessage, res: ServerResponse) => {
  const url = new URL(req.url ?? "/", "http://mock");
  const path = url.pathname;
  try {
    if (path === "/__calls") return send(res, 200, calls);
    if (path === "/__reset") {
      db = seed();
      calls = [];
      failNextWrite = null;
      return send(res, 200, { ok: true });
    }
    // Test-only: replace one table's rows (the retention e2e seeds sale_contacts and orders).
    if (path === "/__seed_table" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)) || "{}") as { table: string; rows: Row[] };
      db[body.table] = body.rows;
      return send(res, 200, { ok: true });
    }
    // Test-only: the next DELETE or PATCH on `table` fails with 500 (a store fault).
    if (path === "/__fail" && req.method === "POST") {
      failNextWrite = JSON.parse((await readBody(req)) || "{}") as { table: string; method: string };
      return send(res, 200, { ok: true });
    }

    if (path === "/auth/v1/user") return send(res, 200, USER);
    // Magic-link callback: verifyOtp({ token_hash }) → a session for the throwaway user.
    if (path === "/auth/v1/verify") {
      const body = JSON.parse((await readBody(req)) || "{}") as Row;
      if (body.token_hash !== E2E.magicLinkTokenHash) return send(res, 403, { code: "otp_expired", message: "invalid token" });
      const now = Math.floor(Date.now() / 1000);
      return send(res, 200, {
        access_token: "e2e-access-token",
        refresh_token: "e2e-refresh-token",
        token_type: "bearer",
        expires_in: 3600,
        expires_at: now + 3600,
        user: USER,
      });
    }
    if (path === "/auth/v1/otp" || path === "/auth/v1/logout") return send(res, 200, {});

    const rpcMatch = path.match(/^\/rest\/v1\/rpc\/([a-z_]+)$/);
    if (rpcMatch) {
      const r = rpc(rpcMatch[1], JSON.parse((await readBody(req)) || "{}") as Row);
      return send(res, r.status, r.body);
    }

    const tableMatch = path.match(/^\/rest\/v1\/([a-z_]+)$/);
    if (tableMatch && req.method === "GET") {
      const rows = query(tableMatch[1], url.searchParams);
      // PostgREST `Prefer: count=exact` answers with the total in Content-Range (`0-N/TOTAL`, or `*/0` when empty).
      if ((req.headers.prefer ?? "").includes("count=exact")) {
        res.setHeader("Content-Range", rows.length === 0 ? "*/0" : `0-${rows.length - 1}/${rows.length}`);
      }
      if ((req.headers.accept ?? "").includes("vnd.pgrst.object")) {
        return rows.length === 1 ? send(res, 200, rows[0]) : send(res, 406, { code: "PGRST116", message: "not one row" });
      }
      return send(res, 200, rows);
    }

    // Writes used by the retention job: DELETE and PATCH with the same top-level filters.
    const writeMatch = path.match(/^\/rest\/v1\/([a-z_]+)$/);
    if (writeMatch && (req.method === "DELETE" || req.method === "PATCH")) {
      const table = writeMatch[1];
      if (failNextWrite && failNextWrite.table === table && failNextWrite.method === req.method) {
        failNextWrite = null;
        return send(res, 500, { message: `mock: injected ${req.method} fault on ${table}` });
      }
      const matched = matchWrite(table, url.searchParams);
      if (req.method === "DELETE") {
        db[table] = (db[table] ?? []).filter((r) => !matched.includes(r));
      } else {
        const patch = JSON.parse((await readBody(req)) || "{}") as Row;
        for (const r of matched) Object.assign(r, patch);
      }
      if ((req.headers.prefer ?? "").includes("count=exact")) {
        res.setHeader("Content-Range", matched.length === 0 ? "*/0" : `0-${matched.length - 1}/${matched.length}`);
      }
      res.writeHead(204);
      return res.end();
    }

    // Signed URL for the private review PDF.
    if (path.startsWith("/storage/v1/object/sign/")) {
      return send(res, 200, { signedURL: `/storage/v1/object/public/e2e-review.pdf` });
    }
    // Agreement PDF bytes for the e-sign envelope.
    if (path.startsWith("/storage/v1/object/")) {
      res.writeHead(200, { "content-type": "application/pdf" });
      return res.end("%PDF-1.4\n%e2e\n");
    }

    // Firma create-and-send.
    if (path.endsWith("/signing-requests/create-and-send")) {
      calls.push({ fn: "firma.create-and-send", args: {} });
      return send(res, 200, { id: "env_e2e", recipients: [{ id: E2E.firmaRecipientId }] });
    }

    send(res, 404, { message: `mock: no route for ${req.method} ${path}` });
  } catch (err) {
    send(res, 500, { message: err instanceof Error ? err.message : String(err) });
  }
};

// Same handler on two listeners: plain HTTP for Supabase, HTTPS for Firma.
createServer(handle).listen(E2E.mockPort, "127.0.0.1", () => {
  console.log(`[mock-supabase] listening on ${E2E.mockPort}`);
});
createHttpsServer(
  { key: readFileSync(path.join(E2E.tlsDir, "key.pem")), cert: readFileSync(path.join(E2E.tlsDir, "cert.pem")) },
  handle,
).listen(E2E.firmaTlsPort, "127.0.0.1", () => {
  console.log(`[mock-supabase] firma https listening on ${E2E.firmaTlsPort}`);
});
