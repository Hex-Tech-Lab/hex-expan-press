import { describe, it, expect } from "vitest";
import { clientKey } from "../privacy/request-limit";
import { tokenHash } from "../../../../payments/src/delivery";

describe("erasure request limiter key", () => {
  it("is derived from the audit IP, so a spoofed forwarding header does not change it", () => {
    const a = new Headers({ "x-real-ip": "203.0.113.7", "x-forwarded-for": "198.51.100.1" });
    const b = new Headers({ "x-real-ip": "203.0.113.7", "x-forwarded-for": "198.51.100.2" });
    expect(clientKey(a)).toBe(clientKey(b));
    expect(clientKey(a)).toBe(tokenHash("203.0.113.7"));
  });

  it("stores a hash, never the raw address", () => {
    expect(clientKey(new Headers({ "x-real-ip": "203.0.113.7" }))).toMatch(/^[0-9a-f]{64}$/);
  });

  it("with no usable address, every such request shares the fallback bucket", () => {
    expect(clientKey(new Headers())).toBe(tokenHash("0.0.0.0"));
  });
});
