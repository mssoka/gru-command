/**
 * How wide GC takes a drawing's words to be (#693 phase 5, docs/PLAN-ROOM.md
 * "Pictures"). A drawing is shown as an image, which cannot load the page's
 * fonts: it draws with the system's own sans-serif, whose widths differ
 * from one computer to the next. So GC measures every run of words itself,
 * from this table, and writes that width into the drawing
 * (`textLength`, `lengthAdjust="spacingAndGlyphs"`): the browser fits the
 * run to exactly that width whatever face it has, and the checks that say a
 * word runs out of its box use the same number.
 *
 * The table is each character's advance, in thousandths of an em, measured
 * in Chromium: the widest of Arial, Helvetica and the Mac's system face, for
 * regular and bold. Faces wider than those (Verdana and DejaVu Sans run
 * about a tenth wider) are drawn a little narrower than they would be,
 * never out of their boxes. Monospace is 0.6 em a character, as Menlo,
 * Consolas, DejaVu Sans Mono and Courier New all are. A character outside
 * the table counts as a full em when it is wide (CJK, Hangul, emoji and
 * the like) and 0.7 em otherwise, more than any Latin letter but W, M and
 * the ligatures. Pure: the page and the server share it.
 */

export type DrawingFontWeight = 'regular' | 'bold';
export type DrawingFontFamily = 'body' | 'mono';

type Runs = readonly (readonly [number, readonly number[]])[];

const WIDTHS: Readonly<Record<DrawingFontWeight, Runs>> = {
  regular: [
    [0x20, [278, 278, 403, 604, 604, 889, 669, 254, 333, 333, 400, 604, 278, 429, 278, 279, 606, 556, 566, 592, 604, 585, 617, 556,
      600, 617, 278, 278, 604, 604, 604, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
      667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 617, 322, 279, 322, 604, 556, 500, 556, 556, 501, 556, 556, 304, 556,
      556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 301, 556, 500, 722, 500, 500, 500, 334, 260, 334, 604]],
    [0xa0, [278, 333, 604, 604, 604, 604, 260, 566, 500, 847, 370, 619, 604, 0, 737, 552, 400, 604, 333, 333, 500, 576, 566, 333,
      500, 333, 365, 619, 834, 834, 834, 611, 667, 667, 667, 667, 667, 667, 1000, 722, 667, 667, 667, 667, 278, 278, 278, 278,
      722, 722, 778, 778, 778, 778, 778, 604, 778, 722, 722, 722, 722, 667, 667, 611, 556, 556, 556, 556, 556, 556, 889, 501,
      556, 556, 556, 556, 278, 278, 278, 278, 556, 556, 556, 556, 556, 556, 556, 604, 611, 556, 556, 556, 556, 500, 556, 500,
      667, 556, 667, 556, 667, 556, 722, 501, 722, 501, 722, 501, 722, 501, 722, 660, 722, 573, 667, 556, 667, 556, 667, 556,
      667, 556, 667, 556, 778, 556, 778, 556, 778, 556, 778, 556, 722, 556, 744, 559, 445, 430, 400, 390, 278, 278, 278, 222,
      278, 278, 778, 444, 500, 222, 667, 500, 500, 556, 265, 556, 222, 556, 295, 556, 334, 556, 252, 722, 556, 722, 556, 722,
      556, 604, 723, 556, 778, 556, 778, 556, 778, 556, 1082, 944, 722, 333, 722, 333, 722, 333, 667, 500, 667, 500, 667, 500,
      667, 500, 611, 301, 611, 375, 611, 320, 722, 556, 722, 556, 722, 556, 722, 556, 722, 556, 722, 556, 944, 722, 667, 500,
      667, 617, 500, 617, 500, 617, 500, 304]],
    [0x2013, [556, 1000]],
    [0x2018, [222, 222]],
    [0x201c, [364, 364]],
    [0x2022, [429]],
    [0x2026, [1000]],
    [0x20ac, [744]],
    [0x2190, [1000]],
    [0x2192, [1000]],
    [0x2212, [604]],
    [0x2713, [866]],
  ],
  bold: [
    [0x20, [278, 333, 474, 639, 647, 890, 722, 270, 382, 382, 449, 647, 278, 441, 278, 303, 656, 556, 603, 630, 647, 625, 652, 572,
      649, 652, 333, 333, 647, 647, 647, 611, 975, 722, 722, 722, 722, 667, 611, 778, 729, 278, 558, 722, 611, 861, 722, 778,
      667, 778, 722, 667, 611, 722, 678, 965, 686, 667, 631, 382, 303, 382, 647, 576, 500, 556, 611, 556, 611, 556, 356, 611,
      611, 278, 278, 556, 278, 889, 611, 611, 611, 611, 389, 556, 355, 611, 556, 790, 556, 556, 505, 389, 280, 389, 647]],
    [0xa0, [278, 333, 647, 647, 647, 647, 280, 646, 500, 854, 372, 659, 647, 0, 737, 552, 449, 647, 337, 352, 500, 627, 646, 333,
      500, 333, 389, 659, 834, 834, 840, 611, 722, 722, 722, 722, 722, 722, 1000, 722, 667, 667, 667, 667, 278, 278, 278, 278,
      722, 722, 778, 778, 778, 778, 778, 647, 778, 722, 722, 722, 722, 667, 667, 626, 556, 556, 556, 556, 556, 556, 889, 556,
      556, 556, 556, 556, 278, 278, 278, 278, 611, 611, 611, 611, 611, 611, 611, 647, 611, 611, 611, 611, 611, 556, 611, 556,
      722, 556, 722, 556, 722, 556, 722, 556, 722, 556, 722, 556, 722, 556, 722, 750, 722, 611, 667, 556, 667, 556, 667, 556,
      667, 556, 667, 556, 778, 611, 778, 611, 778, 611, 778, 611, 729, 611, 768, 611, 420, 430, 425, 420, 278, 278, 278, 278,
      278, 278, 834, 556, 558, 310, 722, 556, 558, 611, 305, 611, 278, 611, 417, 611, 479, 611, 285, 722, 611, 722, 611, 722,
      611, 708, 723, 611, 778, 611, 778, 611, 778, 611, 1080, 944, 722, 389, 722, 389, 722, 389, 667, 556, 667, 556, 667, 556,
      667, 556, 611, 355, 611, 479, 611, 370, 722, 611, 722, 611, 722, 611, 722, 611, 722, 611, 722, 611, 965, 790, 667, 556,
      667, 631, 505, 631, 505, 631, 505, 356]],
    [0x2013, [576, 1000]],
    [0x2018, [278, 278]],
    [0x201c, [500, 500]],
    [0x2022, [441]],
    [0x2026, [1000]],
    [0x20ac, [744]],
    [0x2190, [1000]],
    [0x2192, [1000]],
    [0x2212, [647]],
    [0x2713, [911]],
  ],
};

function tableOf(runs: Runs): ReadonlyMap<number, number> {
  const table = new Map<number, number>();
  for (const [start, widths] of runs) widths.forEach((width, index) => table.set(start + index, width));
  return table;
}

const TABLES: Readonly<Record<DrawingFontWeight, ReadonlyMap<number, number>>> = {
  regular: tableOf(WIDTHS.regular),
  bold: tableOf(WIDTHS.bold),
};

/** Thousandths of an em for a monospace character. */
const MONO_ADVANCE = 600;
/** A character outside the table: a full em when wide, else this. */
const UNKNOWN_ADVANCE = 700;

/** East Asian wide and full-width ranges, and emoji: drawn a full em. */
function isWide(code: number): boolean {
  return (code >= 0x1100 && code <= 0x115f) || (code >= 0x2e80 && code <= 0xa4cf) || (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) || (code >= 0xfe30 && code <= 0xfe4f) || (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) || (code >= 0x1f000 && code <= 0x1faff) || (code >= 0x20000 && code <= 0x3fffd) ||
    (code >= 0x2600 && code <= 0x27bf);
}

/** True for the characters that draw nothing on their own: combining marks
 * and the zero-width joiners (an emoji sequence counts once). */
function isZeroWidth(char: string): boolean {
  return /\p{M}/u.test(char) || char === '\u200d' || char === '\u200c' || char === '\ufe0f' || char === '\ufe0e';
}

/** One character's advance in em. */
export function characterAdvance(char: string, weight: DrawingFontWeight, family: DrawingFontFamily): number {
  if (isZeroWidth(char)) return 0;
  const code = char.codePointAt(0) ?? 0;
  if (isWide(code)) return 1;
  if (family === 'mono') return MONO_ADVANCE / 1000;
  return (TABLES[weight].get(code) ?? UNKNOWN_ADVANCE) / 1000;
}

/** How wide GC takes `text` to be, in the drawing's own units, at
 * `size` with `letterSpacing` added after each character. */
export function textWidth(text: string, size: number, weight: DrawingFontWeight, family: DrawingFontFamily, letterSpacing = 0): number {
  let ems = 0;
  let characters = 0;
  for (const char of text) {
    const advance = characterAdvance(char, weight, family);
    ems += advance;
    if (advance > 0) characters += 1;
  }
  return ems * size + characters * letterSpacing;
}
