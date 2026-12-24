import { expect, it } from "vitest";
import { describeFirmaError, describeFirmaShape } from "../firma_error";

it.each([
  ["credits", { error: "Insufficient credits. Please purchase more", code: "INSUFFICIENT_CREDITS", current_credits: 0 }, "INSUFFICIENT_CREDITS"],
  ["a kept request", { error: "x", code: "INTERNAL", signing_request_id: "0b1c2d3e-0000-4000-8000-000000000001" }, "INTERNAL; signing request 0b1c2d3e-0000-4000-8000-000000000001 was kept"],
  ["one field missing twice", { validation_errors: [{ missing_fields: ["company"] }, { missing_fields: ["company"] }] }, "missing company"],
  ["free text only", { error: "ann@example.com is suppressed" }, "no error code"],
  ["values where names belong", { code: "ann@example.com", phase: "Ann Lee", validation_errors: [null, { missing_fields: ["Ann Lee", 7] }, { missing_fields: "x" }], signing_request_id: 5 }, "no error code"],
  ["one-word values where names belong", { code: "Ann", phase: "Lee", validation_errors: [{ missing_fields: ["Ann", "+201001234567", "201001234567"] }], signing_request_id: "Ann" }, "no error code"],
  ["wrong types", { code: 7, validation_errors: "ann@example.com" }, "no error code"],
])("names %s", (_case, body, text) => {
  expect(describeFirmaError(JSON.stringify(body))).toBe(text);
});

it.each(["", "<html>ann@example.com</html>", "null", "[]", '"ann@example.com"', "{"])("says there is no code in %j", (body) => {
  expect(describeFirmaError(body)).toBe("no error code");
});

it.each([
  [{ id: null, recipients: [] }, "it has id, recipients"],
  [{ "ann@example.com": 1 }, "it is empty"],
  [{}, "it is empty"],
  [null, "it is empty"],
])("describes the shape of %j by names only", (data, text) => {
  expect(describeFirmaShape(data)).toBe(text);
});
