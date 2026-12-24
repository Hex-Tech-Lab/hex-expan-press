import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { verifyFirmaSignature } from "../firma_signature";
import { firmaSignature } from "../../../../tests/helpers/firma-signature";

const SECRET = "a".repeat(64);
const OTHER = "b".repeat(64);
const BODY = '{"id":"evt_1","type":"signing_request.completed"}';
const NOW = 1_800_000_000;
const TOLERANCE = 300;

const verify = (current: string | string[] | undefined, previous?: string | string[], body = BODY) =>
  verifyFirmaSignature({ body, current, previous, secret: SECRET, nowSeconds: NOW, toleranceSeconds: TOLERANCE });

// Every header state, for both headers: the full product, so no pair is left out.
const HEADERS = {
  missing: undefined,
  fresh: firmaSignature(BODY, SECRET, NOW),
  stale: firmaSignature(BODY, SECRET, NOW - TOLERANCE - 1),
  otherSecret: firmaSignature(BODY, OTHER, NOW),
  malformed: "t=abc,v1=zz",
} as const;
type State = keyof typeof HEADERS;
const STATES = Object.keys(HEADERS) as State[];
const expected = (a: State, b: State) => ([a, b].includes("fresh") ? "valid" : [a, b].includes("stale") ? "stale" : "invalid");

describe("verifyFirmaSignature", () => {
  it.each(STATES.flatMap((a) => STATES.map((b) => [a, b, expected(a, b)] as const)))(
    "current %s with previous %s is %s",
    (a, b, verdict) => {
      expect(verify(HEADERS[a], HEADERS[b])).toBe(verdict);
    },
  );

  it.each([
    [NOW - TOLERANCE, "valid"],
    [NOW + TOLERANCE, "valid"],
    [NOW - TOLERANCE - 1, "stale"],
    [NOW + TOLERANCE + 1, "stale"],
  ])("judges the age at the limit (t=%i): %s", (t, verdict) => {
    expect(verify(firmaSignature(BODY, SECRET, t))).toBe(verdict);
  });

  it("refuses the bare digest of the body, which Firma never sends", () => {
    expect(verify(crypto.createHmac("sha256", SECRET).update(BODY).digest("hex"))).toBe("invalid");
  });

  it("refuses a changed body and a changed timestamp", () => {
    expect(verify(HEADERS.fresh, undefined, `${BODY} `)).toBe("invalid");
    expect(verify(HEADERS.fresh.replace(`t=${NOW}`, `t=${NOW + 1}`))).toBe("invalid");
  });

  it.each([
    ["trailing junk", `${HEADERS.fresh}z`],
    ["an extra hex digit", `${HEADERS.fresh}a`],
    ["a second v1", `${HEADERS.fresh},v1=${"0".repeat(64)}`],
    ["a second t", `t=1,${HEADERS.fresh}`],
    ["no t", HEADERS.fresh.split(",")[1]],
    ["no v1", HEADERS.fresh.split(",")[0]],
    ["an empty value", ""],
  ])("refuses a header with %s", (_name, header) => {
    expect(verify(header)).toBe("invalid");
  });

  it("refuses a repeated header", () => {
    expect(verify([HEADERS.fresh, HEADERS.fresh])).toBe("invalid");
  });

  it("accepts a space after the comma and upper-case hex", () => {
    const [t, v1] = HEADERS.fresh.split(",");
    expect(verify(`${t}, v1=${v1.slice(3).toUpperCase()}`)).toBe("valid");
  });
});
