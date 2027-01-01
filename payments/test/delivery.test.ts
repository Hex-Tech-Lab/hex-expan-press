import { createHash } from "node:crypto";
import { describe, it, expect, vi, afterEach } from "vitest";
import { deliverSale, deliverSaleForWebhook, createDubShortLink, tokenHash, newToken, TOKEN_RE, StaleFenceError, type DeliveryDeps } from "../src/delivery";
import { GLOBAL } from "../src/settings_registry";
import { EmailSendError } from "../src/email";

// A definite rejection: the provider refused the request, so no email was accepted.
const definiteRejection = () => new EmailSendError("Resend error (422): invalid to", false, 422, true);

const arg = <T>(m: { mock: { calls: unknown[][] } }, i = 0): T => m.mock.calls[i][0] as T;

const NOW = new Date("2026-10-15T12:00:00Z");
/** A fixed 32-byte test key. Never a real key: tests only need a valid AES-256 key. */
const TEST_LINK_KEY = Buffer.alloc(32, 7);
const PRODUCT = { id: "11111111-1111-4111-8111-111111111111", title: "500K Playbook", releasePath: "p/file.pdf" };

function fakes(over: Partial<DeliveryDeps> & { product?: unknown; inserted?: boolean; confirmed?: boolean } = {}) {
  const recordLinkIssued = vi.fn(async () => over.inserted ?? true);
  const releaseLinkIssued = vi.fn(async () => undefined);
  const sendEmail = vi.fn(async () => ({ id: "e1" }));
  const createShortLink = vi.fn(async (u: string) => `https://go.expanpress.com/abc?to=${encodeURIComponent(u)}`);
  const sendClaims = new Map<string, { state: "claimed" | "sent"; fence: number }>();
  const messages = new Map<string, string>();
  const keyOf = (provider: string, saleId: string, sendKind: string) => `${provider}:${saleId}:${sendKind}`;
  const deps: DeliveryDeps = {
    db: {
      productForAlias: vi.fn(async () => (over.product === undefined ? PRODUCT : (over.product as typeof PRODUCT | null))),
      recordLinkIssued,
      releaseLinkIssued,
      linkStillIssued: vi.fn(async () => true),
      saleRefunded: async () => false,
      deliveryConfirmed: vi.fn(async () => over.confirmed ?? false),
      confirmDelivery: vi.fn(async () => undefined),
      claimDeliverySend: vi.fn(async ({ provider, saleId, sendKind, fence }) => {
        const k = keyOf(provider, saleId, sendKind);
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
        const k = keyOf(provider, saleId, sendKind);
        const existing = sendClaims.get(k);
        if (!existing || existing.state !== "claimed" || existing.fence > fence) {
          throw new StaleFenceError("delivery_sends", k, fence, existing?.fence);
        }
        existing.fence = fence;
      }),
      markDeliverySent: vi.fn(async ({ provider, saleId, sendKind, fence }) => {
        const k = keyOf(provider, saleId, sendKind);
        const existing = sendClaims.get(k);
        const f = fence ?? existing?.fence ?? 0;
        if (!existing || (fence !== undefined && existing.fence > fence)) {
          throw new StaleFenceError("delivery_sends", k, f, existing?.fence);
        }
        existing.state = "sent";
        existing.fence = f;
        messages.delete(k); // the sent write clears the stored message, as in the Supabase store
      }),
      releaseDeliverySend: vi.fn(async ({ provider, saleId, sendKind, fence }) => {
        const k = keyOf(provider, saleId, sendKind);
        const existing = sendClaims.get(k);
        if (existing?.state === "claimed" && (fence === undefined || existing.fence <= fence)) {
          sendClaims.delete(k);
          messages.delete(k);
        }
      }),
      storeClaimMessage: vi.fn(async ({ provider, saleId, sendKind, fence, ciphertext }) => {
        const k = keyOf(provider, saleId, sendKind);
        const existing = sendClaims.get(k);
        // First writer wins: a claim that already holds a message matches no row, as in the store's IS NULL guard.
        if (!existing || existing.state !== "claimed" || existing.fence > (fence ?? 0) || messages.has(k)) {
          throw new StaleFenceError("delivery_sends", k, fence ?? 0, existing?.fence);
        }
        messages.set(k, ciphertext);
      }),
      readClaimMessage: vi.fn(async ({ provider, saleId, sendKind }) => messages.get(keyOf(provider, saleId, sendKind)) ?? null),
    },
    sendEmail, createShortLink, origin: "https://expanpress.com", replyTo: "support@expanpress.com",
    now: () => NOW, newToken: () => "T".repeat(43), linkKey: TEST_LINK_KEY,
  };
  return { deps, recordLinkIssued, releaseLinkIssued, sendEmail, createShortLink, sendClaims, messages };
}
const sale = { provider: "paddle", saleId: "s-1", productAlias: "alias-1", buyerEmail: "buyer@example.com" };

describe("deliverSale", () => {
  it("sends for a Creem sale with no amount input: deliverSale has no total, so a 100%-off order is delivered (the $0 booking proof is in the Creem adapter and ledger tests)", async () => {
    // KYC P1: the discount code takes the order to $0 at Creem. Delivery takes no amount, so it cannot refuse on one.
    const f = fakes();
    expect(await deliverSale({ ...sale, provider: "creem", saleId: "ord_zero_discount" }, f.deps)).toBe("sent");
    expect(f.recordLinkIssued).toHaveBeenCalledTimes(1);
    expect(f.sendEmail).toHaveBeenCalledTimes(1);
  });

  it("does nothing without a buyer email (no grant, no mail)", async () => {
    const f = fakes();
    expect(await deliverSale({ ...sale, buyerEmail: undefined }, f.deps)).toBe("no_email");
    expect(f.recordLinkIssued).not.toHaveBeenCalled();
    expect(f.sendEmail).not.toHaveBeenCalled();
  });

  it("fails closed when the product has no release file: no link to nothing", async () => {
    const f = fakes({ product: { ...PRODUCT, releasePath: null } });
    expect(await deliverSale(sale, f.deps)).toBe("no_release_file");
    expect(f.recordLinkIssued).not.toHaveBeenCalled();
    expect(f.sendEmail).not.toHaveBeenCalled();
  });

  it("stores only the token hash, expiring after the registry TTL, and mails the short link", async () => {
    const f = fakes();
    expect(await deliverSale(sale, f.deps)).toBe("sent");
    const row = arg<{ tokenHash: string; expiresAt: Date; saleId: string; productId: string }>(f.recordLinkIssued);
    expect(row.tokenHash).toBe(tokenHash("T".repeat(43)));
    expect(row.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(row)).not.toContain("T".repeat(43));
    expect(row.expiresAt.getTime() - NOW.getTime()).toBe(7 * 24 * 60 * 60 * 1000);
    expect(row.productId).toBe(PRODUCT.id);
    expect(f.createShortLink).toHaveBeenCalledWith(`https://expanpress.com/books/d/${"T".repeat(43)}`, expect.any(Number));
    const mail = arg<{ to: string; text: string; subject: string }>(f.sendEmail);
    expect(mail.to).toBe("buyer@example.com");
    expect(mail.text).toContain("https://go.expanpress.com/abc");
    expect(mail.text).toContain("valid for 7 days");
    expect(mail.text).not.toMatch(/instant/i);
  });

  it("is a no-op on a second webhook for the same sale once its delivery is confirmed", async () => {
    const f = fakes({ inserted: false, confirmed: true });
    expect(await deliverSale(sale, f.deps)).toBe("duplicate");
    expect(f.sendEmail).not.toHaveBeenCalled();
    expect(f.createShortLink).not.toHaveBeenCalled();
  });

  it("propagates a mail failure to the caller of deliverSale", async () => {
    const f = fakes();
    f.sendEmail.mockRejectedValueOnce(new Error("resend down"));
    await expect(deliverSale(sale, f.deps)).rejects.toThrow("resend down");
  });

  it("releases the issued link row on a definite rejection, so a webhook retry can deliver", async () => {
    const f = fakes();
    f.sendEmail.mockRejectedValueOnce(definiteRejection());
    await expect(deliverSale(sale, f.deps)).rejects.toThrow("Resend error (422)");
    expect(f.releaseLinkIssued).toHaveBeenCalledTimes(1);
    const released = arg<{ saleId: string; tokenHash: string }>(f.releaseLinkIssued);
    expect(released).toEqual({ saleId: "s-1", tokenHash: arg<{ tokenHash: string }>(f.recordLinkIssued).tokenHash });
    f.sendEmail.mockResolvedValueOnce({ id: "e2" });
    await expect(deliverSale(sale, f.deps)).resolves.toBe("sent");
  });

  it("does not release the link row when delivery succeeds", async () => {
    const f = fakes();
    await deliverSale(sale, f.deps);
    expect(f.releaseLinkIssued).not.toHaveBeenCalled();
  });

  it("escapes the product title in the HTML part", async () => {
    const f = fakes({ product: { ...PRODUCT, title: "<img src=x onerror=alert(1)>" } });
    await deliverSale(sale, f.deps);
    const html = arg<{ html: string }>(f.sendEmail).html;
    expect(html).not.toContain("<img");
    expect(html).toContain("&#60;img");
  });
});

describe("tokens", () => {
  it("are 43-character base64url and match the route's validator", () => {
    for (let i = 0; i < 20; i++) expect(newToken()).toMatch(TOKEN_RE);
  });

  it("newToken: valid output decodes to 32 random bytes and never contains padding or '+' '/'", () => {
    for (let i = 0; i < 20; i++) {
      const t = newToken();
      expect(Buffer.from(t, "base64url")).toHaveLength(32);
      expect(t).not.toMatch(/[+/=]/);
    }
    expect(new Set(Array.from({ length: 20 }, () => newToken())).size).toBe(20);
  });

  it("TOKEN_RE rejects empty, short, padded, and '+'-containing token strings", () => {
    expect(TOKEN_RE.test("")).toBe(false);
    expect(TOKEN_RE.test("A".repeat(42))).toBe(false);
    expect(TOKEN_RE.test("A".repeat(43) + "=")).toBe(false);
    expect(TOKEN_RE.test("A".repeat(42) + "+")).toBe(false);
  });

  it("tokenHash: valid token yields a 64-char lowercase hex sha256, deterministic", () => {
    const token = newToken();
    const expected = createHash("sha256").update(token).digest("hex");
    expect(tokenHash(token)).toBe(expected);
    expect(tokenHash(token)).toBe(tokenHash(token));
    expect(tokenHash(token)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("tokenHash: malformed token still hashes (validation lives in the route), and differs from a valid one", () => {
    const malformed = "short";
    expect(TOKEN_RE.test(malformed)).toBe(false);
    expect(tokenHash(malformed)).toMatch(/^[0-9a-f]{64}$/);
    expect(tokenHash(malformed)).not.toBe(tokenHash("A".repeat(43)));
  });

  it("tokenHash: empty string hashes to the known sha256 of empty input", () => {
    expect(tokenHash("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  });

  it("tokenHash: non-string input throws instead of hashing undefined", () => {
    expect(() => tokenHash(undefined as unknown as string)).toThrow();
  });
});

describe("createDubShortLink", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("refuses to run without DUB_API_KEY", async () => {
    vi.stubEnv("DUB_API_KEY", "");
    await expect(createDubShortLink("https://expanpress.com/d/x")).rejects.toThrow("DUB_API_KEY is missing");
  });

  it("returns the shortLink on success and sends the key only in the header", async () => {
    vi.stubEnv("DUB_API_KEY", "dub_test_key");
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ shortLink: "https://go.expanpress.com/abc" }), { status: 200 });
    }) as unknown as typeof fetch;
    expect(await createDubShortLink("https://expanpress.com/d/x", fetchImpl)).toBe("https://go.expanpress.com/abc");
    expect(calls[0].url).toBe("https://api.dub.co/links");
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe("Bearer dub_test_key");
    expect(String(calls[0].init.body)).not.toContain("dub_test_key");
    expect(calls[0].init.signal).toBeInstanceOf(AbortSignal);
  });

  it("throws on a non-2xx response", async () => {
    vi.stubEnv("DUB_API_KEY", "k");
    const fetchImpl = (async () => new Response("no", { status: 402 })) as unknown as typeof fetch;
    await expect(createDubShortLink("https://expanpress.com/d/x", fetchImpl)).rejects.toThrow("HTTP 402");
  });

  it("throws when Dub returns a missing, non-string, or non-https shortLink", async () => {
    vi.stubEnv("DUB_API_KEY", "k");
    const missingImpl = (async () => new Response(JSON.stringify({}), { status: 200 })) as unknown as typeof fetch;
    await expect(createDubShortLink("https://expanpress.com/d/x", missingImpl)).rejects.toThrow("returned no shortLink");

    const httpImpl = (async () => new Response(JSON.stringify({ shortLink: "http://go.expanpress.com/abc" }), { status: 200 })) as unknown as typeof fetch;
    await expect(createDubShortLink("https://expanpress.com/d/x", httpImpl)).rejects.toThrow("returned no shortLink");
  });
});

describe("deliverSaleForWebhook (webhook entry point)", () => {
  it("rethrows a mail failure so the webhook answers non-2xx and the provider retries", async () => {
    const f = fakes();
    f.sendEmail.mockRejectedValueOnce(new Error("resend down"));
    await expect(deliverSaleForWebhook(sale, f.deps)).rejects.toThrow("resend down");
  });

  it("resolves when delivery succeeds", async () => {
    const f = fakes();
    await expect(deliverSaleForWebhook(sale, f.deps)).resolves.toBe("sent");
    expect(f.sendEmail).toHaveBeenCalledTimes(1);
  });
});

describe("deliverSale retry after a failed send (stateful link slot)", () => {
  it("a failed send frees the sale's link slot, and the retry issues and sends a fresh link", async () => {
    const slots = new Set<string>();
    const tokens = ["T".repeat(43), "U".repeat(43)];
    const f = fakes();
    f.deps.newToken = () => tokens.shift() as string;
    f.deps.db.recordLinkIssued = vi.fn(async (row: { saleId: string }) => {
      if (slots.has(row.saleId)) return false;
      slots.add(row.saleId);
      return true;
    });
    f.deps.db.releaseLinkIssued = vi.fn(async (row: { saleId: string }) => {
      slots.delete(row.saleId);
    });
    f.sendEmail.mockRejectedValueOnce(definiteRejection());

    await expect(deliverSale(sale, f.deps)).rejects.toThrow("Resend error (422)");
    expect(slots.size).toBe(0);

    await expect(deliverSale(sale, f.deps)).resolves.toBe("sent");
    expect(f.sendEmail).toHaveBeenCalledTimes(2);
    expect(slots.size).toBe(1);
    const retryText = (f.sendEmail.mock.calls[1] as unknown as [{ text: string }])[0].text;
    expect(retryText).toContain("U".repeat(43));
  });
});

describe("deliverSaleForWebhook never acknowledges an unconfirmed sale", () => {
  it("a failed send whose release also fails: the retry delivers, it does not answer duplicate", async () => {
    const rows = new Set<string>();
    const confirmed = new Set<string>();
    const f = fakes();
    f.deps.db.recordLinkIssued = vi.fn(async (row: { saleId: string; linkGeneration?: number }) => {
      const key = `${row.saleId}:${row.linkGeneration}`;
      if (rows.has(key)) return false;
      rows.add(key);
      return true;
    });
    // The release fails, so the stale link row survives the failed send.
    f.deps.db.releaseLinkIssued = vi.fn(async () => {
      throw new Error("db down");
    });
    f.deps.db.deliveryConfirmed = vi.fn(async (_provider: string, saleId: string) => confirmed.has(saleId));
    f.deps.db.confirmDelivery = vi.fn(async ({ saleId }: { provider: string; saleId: string }) => {
      confirmed.add(saleId);
    });
    // A config refusal (401), not an address refusal: it stays retryable, so the provider's retry is the path under test.
    f.sendEmail.mockRejectedValueOnce(new EmailSendError("Resend error (401): invalid api key", false, 401, true));

    await expect(deliverSaleForWebhook(sale, f.deps)).rejects.toThrow("Resend error (401)");
    expect(rows.size).toBe(1);
    expect(confirmed.has("s-1")).toBe(false);

    await expect(deliverSaleForWebhook(sale, f.deps)).resolves.toBe("sent");
    expect(f.sendEmail).toHaveBeenCalledTimes(2);
    expect(confirmed.has("s-1")).toBe(true);
    // Non-destructive: both link generation rows survive the retry
    expect(rows.size).toBe(2);
  });
});

// The link is released only on a definite rejection. Any other failure is ambiguous: the provider may still
// have accepted the email, so the buyer's link stays valid. A possible duplicate email is accepted.
describe("an ambiguous send error keeps the link; only a definite rejection releases it", () => {
  it("a transport failure keeps the link row", async () => {
    const f = fakes();
    f.sendEmail.mockRejectedValueOnce(new Error("socket hang up"));
    await expect(deliverSale(sale, f.deps)).rejects.toThrow("socket hang up");
    expect(f.releaseLinkIssued).not.toHaveBeenCalled();
  });

  it("a 5xx from Resend keeps the link row", async () => {
    const f = fakes();
    f.sendEmail.mockRejectedValueOnce(new EmailSendError("Resend error (503)", true, 503, false));
    await expect(deliverSale(sale, f.deps)).rejects.toThrow("Resend error (503)");
    expect(f.releaseLinkIssued).not.toHaveBeenCalled();
  });

  it("a send that never settles times out and keeps the link: the send may still be accepted", async () => {
    const f = fakes();
    f.sendEmail.mockImplementationOnce(() => new Promise<never>(() => {}));
    await expect(deliverSale(sale, { ...f.deps, timeoutMs: 20 })).rejects.toThrow(/timed out/);
    expect(f.releaseLinkIssued).not.toHaveBeenCalled();
  });

  it("a definite 4xx rejection releases the link row", async () => {
    const f = fakes();
    f.sendEmail.mockRejectedValueOnce(definiteRejection());
    await expect(deliverSale(sale, f.deps)).rejects.toThrow("Resend error (422)");
    expect(f.releaseLinkIssued).toHaveBeenCalledTimes(1);
  });

  it("a definite 4xx rejection still propagates the send error if releaseDeliverySend fails", async () => {
    const f = fakes();
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    f.sendEmail.mockRejectedValueOnce(definiteRejection());
    (f.deps.db.releaseDeliverySend as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("claim of jane@example.com not released"));
    try {
      await expect(deliverSale(sale, f.deps)).rejects.toThrow("Resend error (422)");
      expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("could not release send claim"));
      expect(errSpy.mock.calls.flat().join(" ")).not.toContain("jane@example.com");
    } finally {
      errSpy.mockRestore();
    }
  });
});

describe("deliverSaleForWebhook fails closed (non-2xx, retryable)", () => {
  it("rejects when the sale has no buyer email, so the provider retries", async () => {
    const f = fakes();
    await expect(deliverSaleForWebhook({ ...sale, buyerEmail: undefined }, f.deps)).rejects.toThrow(/no buyer email/i);
    expect(f.sendEmail).not.toHaveBeenCalled();
  });

  it("rejects when the product is unknown, so the provider retries", async () => {
    const f = fakes({ product: null });
    await expect(deliverSaleForWebhook(sale, f.deps)).rejects.toThrow(/no release file/i);
  });

  it("rejects when the product has no release file, so the provider retries", async () => {
    const f = fakes({ product: { ...PRODUCT, releasePath: null } });
    await expect(deliverSaleForWebhook(sale, f.deps)).rejects.toThrow(/no release file/i);
    expect(f.sendEmail).not.toHaveBeenCalled();
  });
});

describe("deliverSale fence and send_kind validation", () => {
  it.each([-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1, "1" as unknown as number])(
    "rejects invalid fence token (%p) with TypeError before claiming or sending",
    async (badFence) => {
      const f = fakes();
      const err = await deliverSale({ ...sale, fence: badFence }, f.deps).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(TypeError);
      expect((err as Error).message).toContain("fence token must be a non-negative safe integer");
      expect(f.deps.db.claimDeliverySend).not.toHaveBeenCalled();
      expect(f.sendEmail).not.toHaveBeenCalled();
    },
  );

  it("throws when send_kind is blank or missing from settings registry", async () => {
    const f = fakes();
    await expect(deliverSale({ ...sale, sendKind: "  " }, f.deps)).rejects.toThrow("delivery.send_kind is missing");

    const prevSendKind = GLOBAL.delivery.send_kind;
    GLOBAL.delivery.send_kind = "";
    try {
      await expect(deliverSale(sale, f.deps)).rejects.toThrow("delivery.send_kind is missing");
    } finally {
      GLOBAL.delivery.send_kind = prevSendKind;
    }
    expect(f.deps.db.claimDeliverySend).not.toHaveBeenCalled();
    expect(f.sendEmail).not.toHaveBeenCalled();
  });
});

describe("deliverSale and a refund that lands while it runs", () => {
  const down = async () => {
    throw new Error("down");
  };

  it("a refunded sale is closed even when the short link fails, so the provider stops retrying", async () => {
    const f = fakes();
    f.deps.createShortLink = down;
    f.deps.db.saleRefunded = async () => true;
    expect(await deliverSale(sale, f.deps)).toBe("refunded");
    expect(f.sendEmail).not.toHaveBeenCalled();
    expect(f.releaseLinkIssued).toHaveBeenCalledTimes(1);
    expect(f.sendClaims.size).toBe(0);
  });

  it.each(["short link", "refund lookup"])("a failed %s sends nothing, releases the claim and stays an error", async (which) => {
    const f = fakes();
    if (which === "short link") f.deps.createShortLink = down;
    else f.deps.db.saleRefunded = down;
    await expect(deliverSale(sale, f.deps)).rejects.toThrow("down");
    expect(f.sendEmail).not.toHaveBeenCalled();
    expect(f.sendClaims.size).toBe(0);
  });

  it.each([
    ["the read-back", "readClaimMessage", "could not read back the claim message"],
    ["the claim release", "releaseDeliverySend", "could not release the claim after a failed store"],
  ] as const)("a failed store whose %s also fails: logged, nothing sent, retryable 503", async (_name, method, line) => {
    const f = fakes();
    f.deps.db.storeClaimMessage = down;
    f.deps.db[method] = down;
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(deliverSale(sale, f.deps)).rejects.toMatchObject({ httpStatus: 503 });
    expect(logged.mock.calls.flat().join(" ")).toContain(line);
    expect(logged.mock.calls.flat().join(" ")).not.toContain("down");
    logged.mockRestore();
    expect(f.sendEmail).not.toHaveBeenCalled();
    expect(f.sendClaims.size).toBe(1);
  });

  it("a request that runs out of time before the send answers a retryable 503", async () => {
    const f = fakes();
    f.deps.createShortLink = async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      throw new Error("aborted");
    };
    await expect(deliverSale({ ...sale, deadlineAt: Date.now() + 40 }, f.deps)).rejects.toMatchObject({ httpStatus: 503 });
    expect(f.sendEmail).not.toHaveBeenCalled();
  });

  it("refuses a sale id that would make the email idempotency key too long, before any write", async () => {
    const f = fakes();
    await expect(deliverSale({ ...sale, saleId: "s".repeat(300) }, f.deps)).rejects.toThrow("exceeds");
    expect(f.sendClaims.size).toBe(0);
    expect(f.recordLinkIssued).not.toHaveBeenCalled();
  });

  it("a worker that loses the message store reports the lost fence, even when removing its unused link fails", async () => {
    const f = fakes();
    f.deps.db.storeClaimMessage = async () => {
      throw new StaleFenceError("delivery_sends", "k", 1, 2);
    };
    f.deps.db.releaseLinkIssued = down;
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(deliverSale(sale, f.deps)).rejects.toBeInstanceOf(StaleFenceError);
    expect(logged.mock.calls.flat().join(" ")).toContain("could not release link row");
    expect(logged.mock.calls.flat().join(" ")).not.toContain("down");
    logged.mockRestore();
    expect(f.sendEmail).not.toHaveBeenCalled();
  });
});
