/**
 * The visibility rule for names the owner reads, on its own so a page can
 * use it without loading the board's snapshot validator (the Plan room's
 * PLANS words, the mock's plan parser). Mirror of the ledger's rule
 * (`hasVisibleCharacters` in src/notifications/owner-language.ts).
 */

/** True when the value carries at least one visible character: zero-width
 * and format controls (Unicode Cf), controls (Cc), combining marks (M),
 * white space, and the letters that draw as nothing (the Hangul fillers
 * U+115F, U+1160, U+3164 and U+FFA0, the blank Braille pattern U+2800) do
 * not count — a name made only of them shows nothing. */
export function hasVisibleCharacters(value: string): boolean {
  return value.replace(/[\p{Cf}\p{Cc}\p{M}\s\u115f\u1160\u3164\uffa0\u2800]/gu, '') !== '';
}
