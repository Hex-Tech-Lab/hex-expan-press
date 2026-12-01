/**
 * End to end: the daily buyer-data retention job, POST /api/privacy/retention-purge, against the hermetic mock backend.
 *
 * The request is signed the way Upstash QStash signs it (a HS256 JWT with the schedule's URL and the body's SHA-256),
 * and the app verifies it with the official SDK Receiver. Each case seeds one sale whose buyer contact is past the
 * 365-day window and varies its adjustment (none, refund, reversal) and how recent that adjustment is. A sale with a
 * refund or reversal inside the window must keep its contact and identity link (ADR-0092 decision 2). The table covers
 * every adjustment level against both ages, which includes every pairwise combination of the two factors.
 */
import { test, expect, type APIRequestContext } from "@playwright/test";
import { createHash, randomUUID } from "node:crypto";
import { SignJWT, base64url } from "jose";
import { APP_URL, E2E, MOCK_HTTP_URL } from "./constants";

const DAY_MS = 86_400_000;
const PURGE_PATH = "/api/privacy/retention-purge";
const PROVIDER = "polar";
const HASH = (seed: string) => createHash("sha256").update(seed).digest("hex");
const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS).toISOString();

/**
 * The public origin the app verifies QStash signatures against (GLOBAL.site.origin in the settings registry). The
 * Playwright loader cannot import the registry (it is ESM-only), so the spec reads the same value from the mock's
 * system_config, which the harness seeds from the registry. A mismatch makes every signed run fail with 401, loudly.
 */
async function siteOrigin(request: APIRequestContext): Promise<string> {
  const res = await request.get(`${MOCK_HTTP_URL}/rest/v1/system_config?select=*`);
  expect(res.ok()).toBeTruthy();
  const row = ((await res.json()) as Array<{ key: string; value: string }>).find((r) => r.key === "site.origin");
  expect(row?.value, "system_config site.origin must be seeded").toBeTruthy();
  return row!.value;
}

/** Upstash-Signature for the purge route. The app checks the URL against the site origin, so the subject must match it. */
async function signedPurgeHeaders(origin: string, body: string): Promise<Record<string, string>> {
  const url = `${origin}${PURGE_PATH}`;
  const bodyHash = base64url.encode(createHash("sha256").update(body).digest());
  const signature = await new SignJWT({ body: bodyHash })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer("Upstash")
    .setSubject(url)
    .setIssuedAt()
    .setNotBefore(new Date())
    .setExpirationTime("5m")
    .setJti(randomUUID())
    .sign(new TextEncoder().encode(E2E.qstashSigningKey));
  return { "content-type": "application/json", "upstash-signature": signature };
}

async function runPurge(request: APIRequestContext, body = "{}") {
  const origin = await siteOrigin(request);
  return request.post(`${APP_URL}${PURGE_PATH}`, { headers: await signedPurgeHeaders(origin, body), data: body });
}

async function seedTable(request: APIRequestContext, table: string, rows: Array<Record<string, unknown>>) {
  const res = await request.post(`${MOCK_HTTP_URL}/__seed_table`, { data: { table, rows } });
  expect(res.ok()).toBeTruthy();
}

async function readTable(request: APIRequestContext, table: string): Promise<Array<Record<string, unknown>>> {
  const res = await request.get(`${MOCK_HTTP_URL}/rest/v1/${table}?select=*`);
  expect(res.ok()).toBeTruthy();
  return (await res.json()) as Array<Record<string, unknown>>;
}

/** One sale whose buyer contact was captured 400 days ago (past the window), with an optional adjustment. */
function staleSale(saleId: string, emailSeed: string, adjustment: { event: string; daysAgo: number } | null) {
  const emailHash = HASH(emailSeed);
  const orders: Array<Record<string, unknown>> = [
    { provider: PROVIDER, sale_id: saleId, event_type: "sale", email_hash: emailHash, occurred_at: daysAgo(400) },
  ];
  if (adjustment) {
    orders.push({ provider: PROVIDER, sale_id: saleId, event_type: adjustment.event, email_hash: emailHash, occurred_at: daysAgo(adjustment.daysAgo) });
  }
  const contacts = [{ provider: PROVIDER, sale_id: saleId, buyer_email: `${emailSeed}@example.test`, email_hash: emailHash, captured_at: daysAgo(400) }];
  return { orders, contacts };
}

test.describe("retention purge route (POST /api/privacy/retention-purge)", () => {
  test.beforeEach(async ({ request }) => {
    const res = await request.post(`${MOCK_HTTP_URL}/__reset`);
    expect(res.ok()).toBeTruthy();
  });

  test("an unsigned request is refused with 401 and nothing is purged", async ({ request }) => {
    await seedTable(request, "sale_contacts", staleSale("unsigned", "unsigned", null).contacts);
    await seedTable(request, "orders", staleSale("unsigned", "unsigned", null).orders);

    const res = await request.post(`${APP_URL}${PURGE_PATH}`, { data: "{}" });
    expect(res.status()).toBe(401);
    expect(await readTable(request, "sale_contacts")).toHaveLength(1);
  });

  test("a request signed with another key is refused with 401", async ({ request }) => {
    const body = "{}";
    const origin = await siteOrigin(request);
    const forged = await new SignJWT({ body: base64url.encode(createHash("sha256").update(body).digest()) })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer("Upstash")
      .setSubject(`${origin}${PURGE_PATH}`)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(new TextEncoder().encode("not-the-app-key"));
    const res = await request.post(`${APP_URL}${PURGE_PATH}`, {
      headers: { "content-type": "application/json", "upstash-signature": forged },
      data: body,
    });
    expect(res.status()).toBe(401);
  });

  // Pairwise over (adjustment kind) x (adjustment age): none, refund inside, refund outside, reversal inside, reversal outside.
  const cases: Array<{ name: string; adjustment: { event: string; daysAgo: number } | null; held: boolean }> = [
    { name: "no adjustment", adjustment: null, held: false },
    { name: "refund inside the window", adjustment: { event: "refund", daysAgo: 100 }, held: true },
    { name: "refund outside the window", adjustment: { event: "refund", daysAgo: 400 }, held: false },
    { name: "reversal inside the window", adjustment: { event: "refund_reversal", daysAgo: 100 }, held: true },
    { name: "reversal outside the window", adjustment: { event: "refund_reversal", daysAgo: 400 }, held: false },
  ];

  for (const c of cases) {
    test(`purge with ${c.name}: ${c.held ? "held, contact and link kept" : "released, contact and link removed"}`, async ({ request }) => {
      const sale = staleSale("stale", c.name.replace(/\W+/g, "_"), c.adjustment);
      const recent = staleSale("recent", `recent_${c.name.replace(/\W+/g, "_")}`, null);
      recent.contacts[0].captured_at = daysAgo(10);
      recent.orders[0].occurred_at = daysAgo(10);
      await seedTable(request, "orders", [...sale.orders, ...recent.orders]);
      await seedTable(request, "sale_contacts", [...sale.contacts, ...recent.contacts]);

      const first = await runPurge(request);
      expect(first.status()).toBe(200);
      const counts = (await first.json()) as { ok: boolean; contacts_deleted: number; order_links_cleared: number };
      expect(counts.ok).toBe(true);
      expect(counts.contacts_deleted).toBe(c.held ? 0 : 1);

      const contacts = await readTable(request, "sale_contacts");
      expect(contacts.map((r) => r.sale_id).sort()).toEqual(c.held ? ["recent", "stale"] : ["recent"]);

      const saleRow = (await readTable(request, "orders")).find((r) => r.sale_id === "stale" && r.event_type === "sale");
      expect(saleRow?.email_hash).toBe(c.held ? sale.orders[0].email_hash : null);

      // The recent sale is never touched, and a second run changes nothing more (idempotent).
      const recentRow = (await readTable(request, "orders")).find((r) => r.sale_id === "recent");
      expect(recentRow?.email_hash).toBe(recent.orders[0].email_hash);
      const second = await runPurge(request);
      expect(second.status()).toBe(200);
      expect(((await second.json()) as { contacts_deleted: number }).contacts_deleted).toBe(0);
    });
  }

  test("a store fault during the purge returns 500 and deletes nothing", async ({ request }) => {
    const sale = staleSale("faulted", "faulted", null);
    await seedTable(request, "orders", sale.orders);
    await seedTable(request, "sale_contacts", sale.contacts);
    const inject = await request.post(`${MOCK_HTTP_URL}/__fail`, { data: { table: "sale_contacts", method: "DELETE" } });
    expect(inject.ok()).toBeTruthy();

    const res = await runPurge(request);
    expect(res.status()).toBe(500);
    expect(((await res.json()) as { ok: boolean }).ok).toBe(false);
    expect(await readTable(request, "sale_contacts")).toHaveLength(1);
  });
});
