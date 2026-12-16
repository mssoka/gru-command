/**
 * The visibility rule for names the owner reads, on its own so a page can
 * use it without loading the board's snapshot validator (the Plan room's
 * PLANS words, the mock's plan parser). Mirror of the ledger's rule
 * (`hasVisibleCharacters` in src/notifications/owner-language.ts).
 */

/** True when the value carries at least one visible character: zero-width
 * and format controls (Unicode Cf), controls (Cc), and combining marks (M)
 * do not count, nor does white space — a name made only of them shows
 * nothing. */
export function hasVisibleCharacters(value: string): boolean {
  return value.replace(/[\p{Cf}\p{Cc}\p{M}\s]/gu, '') !== '';
}
