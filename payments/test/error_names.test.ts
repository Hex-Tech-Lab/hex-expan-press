// What a log line on the buyers' side may say of an error: facts of a fixed shape, never text that somebody else wrote.
import { describe, expect, it } from "vitest";
import { EmailSendError } from "../src/email.ts";
import { errorFacts, errorNames } from "../src/error_names.ts";

const BUYER = "jane@example.com";
const withFacts = (facts: Record<string, unknown>) => Object.assign(new Error(`failed for ${BUYER}`), facts);

describe("errorFacts", () => {
  it.each([
    ["a refused email", new EmailSendError(`bad address ${BUYER}`, false, 422, true), "EmailSendError (status 422, not retryable, certainly not accepted)"],
    ["an email with an open outcome", new EmailSendError(BUYER, true), "EmailSendError (retryable, may have been accepted)"],
    ["a database code", withFacts({ code: "23505" }), "Error (code 23505)"],
    ["a code raised by our own SQL", withFacts({ code: "P0001" }), "Error (code P0001)"],
    ["an internal fault of the database", withFacts({ code: "XX000" }), "Error (code XX000)"],
    ["a network code", withFacts({ code: "ECONNRESET" }), "Error (code ECONNRESET)"],
    ["a code of the HTTP client", withFacts({ code: "UND_ERR_HEADERS_TIMEOUT" }), "Error (code UND_ERR_HEADERS_TIMEOUT)"],
    ["a code of the database's web interface", withFacts({ code: "PGRST116" }), "Error (code PGRST116)"],
    ["our own answer", withFacts({ httpStatus: 503 }), "Error (status 503)"],
    ["no facts", new TypeError(BUYER), "TypeError"],
    ["not an error", { status: 500, message: BUYER }, "non-Error"],
    ["nothing", null, "non-Error"],
  ])("%s", (_name, err, says) => expect(errorFacts(err)).toBe(says));

  it.each([{ name: BUYER }, { name: "Jane\nSmith" }, { name: "" }, { code: BUYER }, { code: "Jane" }, { code: "JANES" }, { code: "JANE SMITH" }, { code: "23505 jane" }, { code: 42 }, { status: BUYER }, { statusCode: 99.5 }, { status: 20270101 }, { retryable: BUYER }, { definite: "yes" }, { reason: BUYER }])(
    "a value of another shape is left out: %o",
    (facts) => expect(errorFacts(withFacts(facts))).toBe("Error"),
  );
});

describe("errorNames", () => {
  it("names each cause with its facts, and no message", () => {
    const line = errorNames(new Error(BUYER, { cause: new EmailSendError(BUYER, true, 503, false) }));
    expect(line).toBe("Error, caused by EmailSendError (status 503, retryable, may have been accepted)");
  });

  it("ends a chain that leads back to itself", () => {
    const loop = new Error(BUYER);
    loop.cause = loop;
    expect(errorNames(loop).split(", caused by ")).toHaveLength(6);
  });
});
