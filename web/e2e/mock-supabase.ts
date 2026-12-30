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
import { E2E, FILE_BYTES, RELEASE_SHA } from "./constants";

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

function seed(): Record<string, Row[]> {
  return {
    // Storage answers every file with the same bytes, so the agreement has their SHA-256 too.
    product_agreements: [
      { product_id: E2E.productId, document_path: "legal-docs/agreements/e2e.pdf", document_sha256: RELEASE_SHA, document_title: "Creator Publishing Agreement", creator_split_pct: 50 },
    ],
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
        creator_id: E2E.probeCreatorId,
        release_sha256: RELEASE_SHA,
        slug: "e2e_norail_book",
        title: "E2E No-Rail Book",
        store_product_id: "prod_e2e_norail",
        price_usd: "19.00",
        checkout_mode: "live",
      },
      // Test-only: live, priced at 29.00, active whop rail (a provider that is switched on), consents seeded. Probes the 302 routable path.
      {
        id: "7d1f3c2a-9b4e-4f6a-8c1d-2e5b7a9f0a13",
        creator_id: E2E.probeCreatorId,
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
    // Test-only: C1/C2/C3 "given" for the no-rail and control products under E2E.probeCreatorId. C2 hash = release hash.
    consents: [
      ...["7d1f3c2a-9b4e-4f6a-8c1d-2e5b7a9f0a12", "7d1f3c2a-9b4e-4f6a-8c1d-2e5b7a9f0a13"].flatMap((productId, i) =>
        (["C1_data_accuracy", "C2_release_approval", "C3_revenue_split"] as const).map((kind, j) => ({
          id: `22222222-0000-4000-8000-00000000000${i * 3 + j + 1}`,
          creator_id: E2E.probeCreatorId,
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
            release_path: "release/sample_the_quiet_workshop.pdf",
            inside: [{ label: "Chapter 1", text: "Setting Up the Bench — choosing a corner, good light, and a starter kit." }],
          },
        ],
      },
    ],
    product_rails: [
      { product_id: E2E.liveProductId, provider: "whop", weight: 100, checkout_url: "https://whop.com/checkout/plan_e2elive", active: true },
      // Test-only: the control product's only rail. The no-rail product (0a12) deliberately has none.
      { product_id: "7d1f3c2a-9b4e-4f6a-8c1d-2e5b7a9f0a13", provider: "whop", weight: 100, checkout_url: "https://whop.com/checkout/plan_e2econtrol", active: true },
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
    if (value.startsWith("eq.")) rows = rows.filter((r) => String(r[k]) === value.slice(3));
    // Top-level `in.(a,b)` (e.g. consents.kind), the same quoting as embeddedTest.
    else if (value.startsWith("in.(") && value.endsWith(")")) {
      const items = value.slice(4, -1).split(",").map((s) => s.trim().replace(/^"|"$/g, ""));
      rows = rows.filter((r) => items.includes(String(r[k])));
    }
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
  const limit = params.get("limit");
  return limit ? rows.slice(0, Number(limit)) : rows;
}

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
      // The agreement is sent in the name typed for C1, read by signer.
      typed_name: args.p_typed_name,
      signed_by: E2E.userId,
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
      return send(res, 200, { ok: true });
    }

    if (path === "/auth/v1/user") return send(res, 200, USER);
    // Magic-link callback: verifyOtp({ token_hash }) → a session for the throwaway user.
    if (path === "/auth/v1/verify") {
      const body = JSON.parse((await readBody(req)) || "{}") as Row;
      if (body.token_hash !== E2E.magicLinkTokenHash) return send(res, 403, { code: "otp_expired", message: "invalid token" });
      const now = Math.floor(Date.now() / 1000);
      return send(res, 200, {
        access_token: E2E.accessToken,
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
    // My own record of an e-sign envelope, stored before the envelope is sent.
    if (tableMatch?.[1] === "esign_envelopes" && req.method === "POST") {
      calls.push({ fn: "insert.esign_envelopes", args: JSON.parse((await readBody(req)) || "{}") as Row });
      return send(res, 201, null);
    }
    if (tableMatch && req.method === "GET") {
      // Row level security (products_read, consents): a signed-in creator reads only their own rows; the server's own key reads all.
      // Added to the request's own filter, never in its place: another creator's rows are then none, as on the real database.
      const signedIn = req.headers.authorization === `Bearer ${E2E.accessToken}`;
      if (signedIn && ["products", "consents"].includes(tableMatch[1])) url.searchParams.append("creator_id", `eq.${E2E.creatorId}`);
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

    // Signed URL for the release file. The storage client puts its own address, /storage/v1 included, in front.
    if (path.startsWith("/storage/v1/object/sign/")) {
      return send(res, 200, { signedURL: "/object/public/e2e-review.pdf" });
    }
    // The release file and the agreement PDF.
    if (path.startsWith("/storage/v1/object/")) {
      res.writeHead(200, { "content-type": "application/pdf" });
      return res.end(FILE_BYTES);
    }

    // Firma: create a draft, then send it.
    if (req.method === "POST" && path.endsWith("/signing-requests")) {
      calls.push({ fn: "firma.create", args: {} });
      return send(res, 201, { id: "env_e2e", recipients: [{ id: E2E.firmaRecipientId }] });
    }
    if (req.method === "POST" && path.endsWith("/signing-requests/env_e2e/send")) {
      calls.push({ fn: "firma.send", args: {} });
      return send(res, 200, { success: true });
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
