import { expect, it } from "vitest";
import { releaseKeyFingerprint } from "../src/release_key.ts";

const SHA = "a1".repeat(32);

it.each([`release/${SHA}/Book.pdf`, `${SHA}/Book.pdf`, `books/x/${SHA}/Book 2027.epub`, `release/${SHA}/..Book.pdf`])("reads the fingerprint in %s", (path) => {
  expect(releaseKeyFingerprint(path)).toBe(SHA);
});

it.each(["", "release/x.pdf", `release/${SHA}`, `release/${SHA}/`, `release/${SHA}.pdf`, `release/${SHA}/more/x.pdf`, `release/${SHA}0/x.pdf`, `release/${SHA.toUpperCase()}/x.pdf`, `release/${SHA}/.`, `release/${SHA}/..`, `other/../${SHA}/x.pdf`, `./${SHA}/x.pdf`, `/release/${SHA}/x.pdf`, `/${SHA}/x.pdf`, `release//${SHA}/x.pdf`, `release/${SHA}//x.pdf`, `release/${SHA}/ `, ` release/${SHA}/x.pdf`, `release/${SHA}/x.pdf `, `release/${SHA}/%2e%2e`, `release/${SHA}/a?b`, `release/${SHA}/a#b`, `release/${SHA}/a\\b`, `release/${SHA}/a\n`, `release/${SHA}/é.pdf`])(
  "finds none in %j", (path) => {
    expect(releaseKeyFingerprint(path)).toBeNull();
  },
);
