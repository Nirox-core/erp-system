/**
 * Canonical product category. Pure and client-safe (Creatable Category Combobox + server actions).
 * Mirrors `app.normalize_category()` in migration 021, which the products trigger applies on every
 * insert / category update, so both sides store one spelling per category:
 *   - trim, collapse every whitespace run to one space
 *   - Title Case: a letter is upper-cased when the previous character is not a letter, digit or
 *     apostrophe ("men's wear" -> "Men's Wear", "t-shirts" -> "T-Shirts"), lower-cased otherwise
 *   - empty -> null
 */
const WORD_CONTINUES = /[\p{L}\p{N}'\u2019]/u;

export const CATEGORY_MAX_LENGTH = 120;

export function normalizeCategory(input: string | null | undefined): string | null {
  if (typeof input !== "string") return null;
  const collapsed = input.replace(/\s+/gu, " ").trim();
  if (collapsed.length === 0) return null;
  let out = "";
  let prev = " ";
  // Iterate by code point so astral characters are not split.
  for (const ch of collapsed) {
    out += WORD_CONTINUES.test(prev) ? ch.toLowerCase() : ch.toUpperCase();
    prev = ch;
  }
  return out;
}
