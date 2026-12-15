import { describe, expect, it } from "vitest";
import { rate4 } from "../src/provider.ts";

describe("rate4", () => {
  it("rounds a half-way decimal up on its decimal text, not on the binary product", () => {
    expect(rate4(1.00005)).toBe(1.0001);
    expect(rate4(52.12345)).toBe(52.1235);
  });
  it("keeps ordinary rounding and four places", () => {
    expect(rate4(1.23444)).toBe(1.2344);
    expect(rate4(48.5)).toBe(48.5);
    expect(rate4(0)).toBe(0);
  });
  it("falls back to the multiply for a value printed in exponent form", () => {
    expect(rate4(1e-7)).toBe(0);
    expect(rate4(1.2e21)).toBe(1.2e21);
  });
});
