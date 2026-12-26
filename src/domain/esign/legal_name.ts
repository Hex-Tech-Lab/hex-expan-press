/** Korean fillers: Unicode calls them letters, but they show nothing. */
const BLANK_LETTER = /[\u115f\u1160\u3164\uffa0]/;

/**
 * Whether a typed name can stand as a legal name: a first and a last name. Each starts with a letter and has two or more letters;
 * accents and vowel marks typed as separate characters, apostrophes and hyphens are allowed between and after them.
 * The database has a wider form of this rule: private.is_plausible_full_name.
 */
export function isFullLegalName(name: string): boolean {
  if (BLANK_LETTER.test(name)) return false;
  const words = name.trim().split(/\s+/);
  return words.length >= 2 && words.every((word) => /^\p{L}[\p{L}\p{M}'’-]*$/u.test(word) && (word.match(/\p{L}/gu) ?? []).length >= 2);
}
