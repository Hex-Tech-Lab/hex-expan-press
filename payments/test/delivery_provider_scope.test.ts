import { describe, it, expect, vi } from "vitest";
import { deliverSale, StaleFenceError, type DeliveryDeps } from "../src/delivery";

// A fixed 32-byte test key for the held-claim message store. Never a real key.
const TEST_LINK_KEY = Buffer.alloc(32, 7);

// Two providers can issue the same sale ID. A delivery confirmed for one must not
// stop the other provider's buyer from getting a link. Sourcery, PR #112.
function providerScopedDeps() {
  const confirmed = new Set<string>();
  const sendClaims = new Map<string, { state: "claimed" | "sent"; fence: number }>();
  const messages = new Map<string, string>();
  const sendEmail = vi.fn(async () => ({ id: "e1" }));
  const deps: DeliveryDeps = {
    db: {
      productForAlias: vi.fn(async () => ({ id: "11111111-1111-4111-8111-111111111111", title: "Playbook", releasePath: "p/file.pdf" })),
      recordLinkIssued: vi.fn(async () => true),
      releaseLinkIssued: vi.fn(async () => undefined),
      linkStillIssued: vi.fn(async () => true),
      saleRefunded: async () => false,
      deliveryConfirmed: vi.fn(async (provider: string, saleId: string) => confirmed.has(`${provider}:${saleId}`)),
      confirmDelivery: vi.fn(async ({ provider, saleId }: { provider: string; saleId: string }) => {
        confirmed.add(`${provider}:${saleId}`);
      }),
      claimDeliverySend: vi.fn(async ({ provider, saleId, sendKind, fence }) => {
        const k = `${provider}:${saleId}:${sendKind}`;
        const f = fence ?? 0;
        const existing = sendClaims.get(k);
        if (!existing) {
          sendClaims.set(k, { state: "claimed", fence: f });
          return { outcome: "claimed" as const, fence: f };
        }
        if (existing.fence > f) throw new StaleFenceError("delivery_sends", k, f, existing.fence);
        existing.fence = f;
        return { outcome: existing.state === "sent" ? ("already_sent" as const) : ("already_claimed" as const), fence: f };
      }),
      assertSendFence: vi.fn(async ({ provider, saleId, sendKind, fence }) => {
        const k = `${provider}:${saleId}:${sendKind}`;
        const existing = sendClaims.get(k);
        if (!existing || existing.state !== "claimed" || existing.fence > fence) {
          throw new StaleFenceError("delivery_sends", k, fence, existing?.fence);
        }
        existing.fence = fence;
      }),
      markDeliverySent: vi.fn(async ({ provider, saleId, sendKind, fence }) => {
        const k = `${provider}:${saleId}:${sendKind}`;
        const existing = sendClaims.get(k);
        const f = fence ?? existing?.fence ?? 0;
        if (!existing || (fence !== undefined && existing.fence > fence)) {
          throw new StaleFenceError("delivery_sends", k, f, existing?.fence);
        }
        existing.state = "sent";
        messages.delete(k); // the sent write clears the stored message, as in the Supabase store
        existing.fence = f;
      }),
      releaseDeliverySend: vi.fn(async ({ provider, saleId, sendKind, fence }) => {
        const k = `${provider}:${saleId}:${sendKind}`;
        const existing = sendClaims.get(k);
        if (existing?.state === "claimed" && (fence === undefined || existing.fence <= fence)) {
          sendClaims.delete(k);
          messages.delete(k);
        }
      }),
      storeClaimMessage: vi.fn(async ({ provider, saleId, sendKind, fence, ciphertext }) => {
        const k = `${provider}:${saleId}:${sendKind}`;
        const existing = sendClaims.get(k);
        if (!existing || existing.state !== "claimed" || existing.fence > (fence ?? 0) || messages.has(k)) {
          throw new StaleFenceError("delivery_sends", k, fence ?? 0, existing?.fence);
        }
        messages.set(k, ciphertext);
      }),
      readClaimMessage: vi.fn(async ({ provider, saleId, sendKind }) => messages.get(`${provider}:${saleId}:${sendKind}`) ?? null),
    },
    sendEmail,
    createShortLink: vi.fn(async (u: string) => `https://go.expanpress.com/abc?to=${encodeURIComponent(u)}`),
    origin: "https://expanpress.com",
    replyTo: "support@expanpress.com", linkKey: TEST_LINK_KEY,
    now: () => new Date("2026-10-15T12:00:00Z"),
    newToken: () => "T".repeat(43),
  };
  return { deps, sendEmail, confirmed };
}

describe("delivery is scoped by provider as well as sale ID", () => {
  it("a sale confirmed for paddle does not block fungies with the same sale ID", async () => {
    const f = providerScopedDeps();
    expect(await deliverSale({ provider: "paddle", saleId: "shared-42", productAlias: "a", buyerEmail: "p@example.com" }, f.deps)).toBe("sent");
    expect(await deliverSale({ provider: "fungies", saleId: "shared-42", productAlias: "a", buyerEmail: "f@example.com" }, f.deps)).toBe("sent");
    expect(f.sendEmail).toHaveBeenCalledTimes(2);
  });

  it("a retry for the same provider and sale ID is still a duplicate", async () => {
    const f = providerScopedDeps();
    await deliverSale({ provider: "paddle", saleId: "shared-42", productAlias: "a", buyerEmail: "p@example.com" }, f.deps);
    expect(await deliverSale({ provider: "paddle", saleId: "shared-42", productAlias: "a", buyerEmail: "p@example.com" }, f.deps)).toBe("duplicate");
    expect(f.sendEmail).toHaveBeenCalledTimes(1);
  });

  const PRODUCT = "11111111-1111-4111-8111-111111111111";
  it.each([[PRODUCT, true], [undefined, undefined]] as const)("a sale marked for product %s writes a link with copyRequired %s", async (copyOfProduct, copyRequired) => {
    const f = providerScopedDeps();
    await deliverSale({ provider: "whop", saleId: "pay_1", productAlias: "a", buyerEmail: "p@example.com", copyOfProduct }, f.deps);
    expect(vi.mocked(f.deps.db.recordLinkIssued).mock.calls[0][0].copyRequired).toBe(copyRequired);
  });

  it("a marked sale whose store id names another product now claims nothing and sends nothing", async () => {
    const f = providerScopedDeps();
    const sale = { provider: "whop", saleId: "pay_1", productAlias: "a", buyerEmail: "p@example.com", copyOfProduct: "another product" };
    await expect(deliverSale(sale, f.deps)).rejects.toMatchObject({ reason: "product_changed", httpStatus: 422 });
    expect(f.deps.db.claimDeliverySend).not.toHaveBeenCalled();
    expect(f.sendEmail).not.toHaveBeenCalled();
  });

  it("a repeat after the store id changed is done when the email is already out, and touches no claim", async () => {
    const f = providerScopedDeps();
    f.confirmed.add("whop:pay_1");
    const sale = { provider: "whop", saleId: "pay_1", productAlias: "a", buyerEmail: "p@example.com", copyOfProduct: "another product" };
    expect(await deliverSale(sale, f.deps)).toBe("duplicate");
    expect(f.deps.db.claimDeliverySend).not.toHaveBeenCalled();
    expect(f.sendEmail).not.toHaveBeenCalled();
  });

  it("a marked copy is still sent when the release file of the book was withdrawn, and a shared file is not", async () => {
    const f = providerScopedDeps();
    f.deps.db.productForAlias = async () => ({ id: PRODUCT, title: "Book", releasePath: null });
    const sale = { provider: "whop", saleId: "pay_1", productAlias: "a", buyerEmail: "p@example.com" };
    expect(await deliverSale(sale, f.deps)).toBe("no_release_file");
    expect(await deliverSale({ ...sale, copyOfProduct: PRODUCT }, f.deps)).toBe("sent");
  });

  it("a repeat after the store id lost its book is done when the email is already out", async () => {
    const f = providerScopedDeps();
    f.deps.db.productForAlias = async () => null;
    const sale = { provider: "whop", saleId: "pay_1", productAlias: "a", buyerEmail: "p@example.com", copyOfProduct: PRODUCT };
    expect(await deliverSale(sale, f.deps)).toBe("no_release_file");
    f.confirmed.add("whop:pay_1");
    expect(await deliverSale(sale, f.deps)).toBe("duplicate");
  });

  it("the confirmation records the provider it was written for", async () => {
    const f = providerScopedDeps();
    await deliverSale({ provider: "paddle", saleId: "shared-42", productAlias: "a", buyerEmail: "p@example.com" }, f.deps);
    expect([...f.confirmed]).toEqual(["paddle:shared-42"]);
  });
});
