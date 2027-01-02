// What the checkout asks before it sends a buyer to the payment provider (payments/src/delivery_gaps.ts).
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deliveryGaps } from "../src/delivery_gaps";

const REDIS = "the Redis address or token is missing or malformed";
const SANDBOX = "wmagphohfsbjolssqctf";
const READY: Record<string, string> = {
  VERCEL_ENV: "production",
  UPSTASH_REDIS_REST_URL: "https://redis.example",
  UPSTASH_REDIS_REST_TOKEN: "t",
  KV_REST_API_URL: "",
  KV_REST_API_TOKEN: "",
  DELIVERY_LINK_KEY: randomBytes(32).toString("base64"),
  RESEND_API_KEY: "r",
  DUB_API_KEY: "d",
  EMAIL_FROM: "",
  SUPABASE_URL: "https://hywqftbcjhfjegypzpzd.supabase.co",
  PAYMENTS_SANDBOX_DATABASE_REF: "",
  DELIVERY_DOWNLOAD_ORIGIN: "",
};

beforeEach(() => {
  for (const [name, value] of Object.entries(READY)) vi.stubEnv(name, value);
});
afterEach(() => vi.unstubAllEnvs());

describe("what is missing before a sale", () => {
  it("nothing when everything is there, with either name of the Redis settings", () => {
    expect(deliveryGaps()).toEqual([]);
    vi.stubEnv("UPSTASH_REDIS_REST_URL", "");
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "");
    vi.stubEnv("KV_REST_API_URL", "https://redis.example");
    vi.stubEnv("KV_REST_API_TOKEN", "t");
    expect(deliveryGaps()).toEqual([]);
  });

  it.each<[string, Record<string, string>, string]>([
    ["no Redis address", { UPSTASH_REDIS_REST_URL: "" }, REDIS],
    ["no Redis token", { UPSTASH_REDIS_REST_TOKEN: "" }, REDIS],
    ["a blank Redis address", { UPSTASH_REDIS_REST_URL: "   " }, REDIS],
    ["a Redis address that is none", { UPSTASH_REDIS_REST_URL: "not-a-url" }, REDIS],
    ["a Redis address without https", { UPSTASH_REDIS_REST_URL: "http://redis.example" }, REDIS],
    ["a blank Redis token", { UPSTASH_REDIS_REST_TOKEN: "  " }, REDIS],
    ["no key for the stored message", { DELIVERY_LINK_KEY: "" }, "DELIVERY_LINK_KEY is missing or is no 32-byte key"],
    ["a key of the wrong length", { DELIVERY_LINK_KEY: randomBytes(16).toString("base64") }, "DELIVERY_LINK_KEY is missing or is no 32-byte key"],
    ["no mail key", { RESEND_API_KEY: " " }, "RESEND_API_KEY is not set"],
    ["no key for the short link", { DUB_API_KEY: "" }, "DUB_API_KEY is not set"],
    ["a sender of another domain", { EMAIL_FROM: "Books <books@elsewhere.example>" }, "the sender of our emails is not on our sending domain"],
    ["a blank sender", { EMAIL_FROM: "  " }, "the sender of our emails is not on our sending domain"],
    ["a sandbox with the live address", { PAYMENTS_SANDBOX_DATABASE_REF: SANDBOX, SUPABASE_URL: `https://${SANDBOX}.supabase.co`, DELIVERY_DOWNLOAD_ORIGIN: "https://expanpress.com" }, "DELIVERY_DOWNLOAD_ORIGIN does not name this site"],
    ["a sandbox without an address of its own", { PAYMENTS_SANDBOX_DATABASE_REF: SANDBOX, SUPABASE_URL: `https://${SANDBOX}.supabase.co` }, "DELIVERY_DOWNLOAD_ORIGIN does not name this site"],
  ])("%s", (_name, change, gap) => {
    for (const [name, value] of Object.entries(change)) vi.stubEnv(name, value);
    expect(deliveryGaps()).toEqual([gap]);
  });

  it("names every gap at once, and never a value", () => {
    vi.stubEnv("DELIVERY_LINK_KEY", "secret-but-wrong");
    vi.stubEnv("RESEND_API_KEY", "");
    vi.stubEnv("EMAIL_FROM", "secret@elsewhere.example");
    expect(deliveryGaps()).toHaveLength(3);
    expect(deliveryGaps().join()).not.toMatch(/secret|elsewhere/);
  });

  it("asks nothing on a developer's computer", () => {
    vi.stubEnv("VERCEL_ENV", undefined);
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("AWS_LAMBDA_FUNCTION_NAME", "");
    vi.stubEnv("RESEND_API_KEY", "");
    expect(deliveryGaps()).toEqual([]);
  });
});
