/**
 * Whether a typed name can stand as a legal name: a first and a last name. Each starts with a letter and has two or more letters;
 * accents and vowel marks typed as separate characters, apostrophes and hyphens are allowed between and after them.
 */
export function isFullLegalName(name: string): boolean {
  const words = name.trim().split(/\s+/);
  return words.length >= 2 && words.every((word) => /^\p{L}[\p{L}\p{M}'’-]*$/u.test(word) && (word.match(/\p{L}/gu) ?? []).length >= 2);
}
