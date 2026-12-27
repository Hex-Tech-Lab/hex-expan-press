import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ verify: vi.fn(), report: vi.fn(), SignatureError: class SignatureError extends Error {} }));
vi.mock("@upstash/qstash", () => ({ Receiver: class { verify = h.verify; }, SignatureError: h.SignatureError }));
vi.mock("../../../../src/infrastructure/fault_reporter", () => ({ reportPaymentFault: h.report }));
import { readQstashJob } from "../qstash-job";

const LIMIT = 262_144;
const URL_OF_JOB = "https://books.example.test/api/job";
const read = (body: BodyInit | null, maxBytes = LIMIT) =>
  readQstashJob(new NextRequest(URL_OF_JOB, { method: "POST", headers: { "upstash-signature": "s" }, body, duplex: "half" } as ConstructorParameters<typeof NextRequest>[1]), () => URL_OF_JOB, { area: "a", job: "j", maxBytes });

beforeEach(() => {
  vi.resetAllMocks();
  vi.restoreAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.verify.mockResolvedValue(true);
});

describe("the body of a job", () => {
  it.each(["", '{"a":"é€😀"}', "x".repeat(LIMIT)])("is checked and given back as it was sent", async (body) => {
    expect(await read(body || null)).toEqual({ body });
    expect(h.verify).toHaveBeenCalledExactlyOnceWith({ signature: "s", body, url: URL_OF_JOB });
  });

  it("is refused with 413 Payload Too Large one byte over the limit, before the signature check", async () => {
    const answer = await read("x".repeat(LIMIT + 1));
    expect("refusal" in answer && answer.refusal.status).toBe(413);
    expect(h.verify).not.toHaveBeenCalled();
    // Anybody can send one, so it must not use up the Sentry quota.
    expect(h.report).not.toHaveBeenCalled();
  });

  it("is not read to its end when it is too large", async () => {
    let sent = 0;
    const endless = new ReadableStream<Uint8Array>({ pull: (c) => void c.enqueue(new Uint8Array(65_536).fill((sent++, 120))) });
    const answer = await read(endless);
    expect("refusal" in answer && answer.refusal.status).toBe(413);
    expect(sent).toBeLessThan(LIMIT / 65_536 + 5);
  });

  it.each([0, Number.NaN, "big" as unknown as number])("is not read at all when the limit is no size: %s", async (limit) => {
    const answer = await read("{}", limit);
    expect("refusal" in answer && answer.refusal.status).toBe(500);
    expect(h.report).toHaveBeenCalledOnce();
  });
});
