/** Whether a typed name can stand as a legal name: a first and a last name, each of two or more letters (apostrophes and hyphens allowed). */
export function isFullLegalName(name: string): boolean {
  const words = name.trim().split(/\s+/);
  return words.length >= 2 && words.every((word) => /^[\p{L}'’-]{2,}$/u.test(word));
}
