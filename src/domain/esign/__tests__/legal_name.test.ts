import { expect, it } from "vitest";
import { isFullLegalName } from "../legal_name.ts";

it.each(["Jane Example", "  Jane   van Example ", "Zoë D’Arcy-Müller", "خالد أحمد", "Jo Li", "Zoe\u0308 Example", "خالد\u064E أحمد", "Anne-Marie O'Neil"])("accepts '%s'", (name) => {
  expect(isFullLegalName(name)).toBe(true);
});

it.each(["", " ", "Jane", "Jane E", "Jane E.", "Jane 123", "jane@example.com Example", "Jane <b>", "-- --", "'' ''", "-a -b", "Jane ’’", "\u3164\u3164 \u3164\u3164", "Jane Exam\u1160ple"])("refuses '%s'", (name) => {
  expect(isFullLegalName(name)).toBe(false);
});
