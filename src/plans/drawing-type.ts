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
 * regular and bold, for Latin; for Greek and Cyrillic the widest of Arial
 * and the system face, and for Hebrew Arial's, which the stack GC writes
 * draws it with on the Mac and on Linux (Helvetica draws these in a
 * fallback face the stack never reaches). Their letters stand side by
 * side, each its own width. Faces wider than those (Verdana
 * and DejaVu Sans run about a tenth wider) are drawn a little narrower than
 * they would be, never out of their boxes. Monospace is 0.6 em a character,
 * as Menlo, Consolas, DejaVu Sans Mono and Courier New all are. CJK, Hangul
 * and the other wide characters are a full em; an emoji is 1.25 em for each
 * one drawn (a family joined with U+200D, a skin tone, a flag's pair), as
 * Apple Color Emoji and Noto Color Emoji draw it.
 *
 * Some words GC cannot measure: Arabic joins its letters and Devanagari
 * stacks them, each in its own way in each face, and Thai and every other
 * script differ from face to face. A run with any such letter is `known:
 * false`, with a width that is GC's best guess from what Chromium draws:
 * GC writes no `textLength` for it, so the browser draws it as it is, and
 * the checks that measure it give a hint at most. Pure: the page and the
 * server share it.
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
    [0x370, [437, 437, 437, 437, 333, 333, 437, 437]],
    [0x37a, [333, 500, 500, 500, 278, 437]],
    [0x384, [500, 500, 667, 278, 784, 838, 384]],
    [0x38c, [798]],
    [0x38e, [855, 801, 263, 667, 667, 551, 668, 667, 617, 722, 778, 278, 667, 668, 833, 722, 650, 778, 722, 667]],
    [0x3a3, [618, 611, 667, 798, 667, 835, 748, 278, 667, 581, 498, 580, 263, 547, 581, 575, 518, 557, 498, 441, 580, 562, 263, 529,
      528, 576, 518, 448, 556, 690, 569, 493, 617, 479, 547, 678, 539, 713, 781, 263, 547, 556, 547, 781, 437, 923, 923, 772,
      958, 772, 923, 885, 601, 778, 614, 722, 923, 611, 419, 625, 529, 756, 797, 891, 833, 674, 556, 674, 500, 667, 667, 609,
      596, 737, 554, 464, 410, 601, 608, 500, 278, 778, 509, 509, 667, 556, 722, 833, 733, 701, 722, 722, 722, 667, 667, 865,
      542, 719, 667, 278, 278, 505, 1057, 1071, 854, 618, 719, 635, 719, 667, 656, 667, 542, 723, 667, 952, 604, 719, 719, 618,
      687, 841, 722, 778, 719, 667, 722, 611, 635, 792, 667, 744, 667, 920, 964, 792, 885, 656, 719, 1010, 722, 556, 573, 531,
      419, 583, 556, 748, 465, 559, 559, 485, 583, 688, 552, 556, 542, 559, 511, 458, 500, 823, 500, 573, 521, 802, 823, 625,
      719, 521, 510, 750, 542, 556, 556, 568, 419, 510, 500, 222, 278, 222, 906, 813, 568, 485, 559, 500, 552, 1338, 687, 778,
      613, 1017, 735, 668, 500, 950, 726, 935, 729, 1053, 867, 604, 542, 832, 722, 778, 556, 803, 631, 803, 631, 1375, 1139, 833,
      614, 1191, 852, 1338, 687, 722, 500, 628]],
    [0x48a, [738, 576, 656, 521, 667, 559, 523, 419, 547, 438, 670, 549, 998, 769, 604, 465, 661, 512, 672, 517, 643, 505, 744, 572,
      753, 573, 993, 752, 1137, 870, 942, 753, 722, 511, 611, 458, 622, 500, 622, 500, 675, 504, 925, 691, 711, 542, 697, 545,
      675, 556, 861, 666, 861, 666, 278, 952, 748, 667, 551, 715, 587, 722, 552, 737, 568, 667, 521, 875, 719, 222, 667, 556,
      667, 556, 1000, 889, 667, 556, 752, 556, 752, 556, 952, 748, 604, 465, 604, 545, 719, 559, 719, 559, 778, 556, 778, 556,
      778, 556, 719, 510, 635, 500, 635, 500, 635, 500, 667, 521, 542, 419, 885, 719, 547, 499, 667, 500, 667, 500]],
    [0x5be, [383]],
    [0x5c0, [275]],
    [0x5c3, [278]],
    [0x5c6, [353]],
    [0x5d0, [563, 542, 399, 508, 602, 247, 382, 599, 590, 247, 509, 461, 463, 599, 601, 247, 353, 574, 529, 566, 546, 461, 479, 550,
      509, 694, 643]],
    [0x5ef, [750, 493, 493, 493, 236, 417]],
    [0x20aa, [815]],
    [0x20b4, [604]],
    [0x20b9, [604, 604]],
    [0x20bd, [604]],
    [0x2116, [1073]],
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
    [0x370, [437, 437, 437, 437, 333, 333, 437, 437]],
    [0x37a, [333, 556, 556, 556, 333, 437]],
    [0x384, [500, 500, 722, 333, 853, 908, 474]],
    [0x38c, [856]],
    [0x38e, [927, 862, 307, 722, 722, 601, 719, 667, 631, 729, 778, 278, 722, 675, 861, 722, 644, 778, 727, 667]],
    [0x3a3, [619, 611, 667, 873, 686, 822, 802, 278, 667, 636, 559, 634, 307, 582, 636, 610, 566, 606, 559, 467, 634, 598, 307, 582,
      569, 627, 563, 483, 611, 766, 619, 538, 684, 533, 582, 747, 594, 753, 845, 307, 582, 611, 582, 845, 437, 923, 923, 770,
      1001, 770, 923, 964, 676, 829, 642, 722, 923, 611, 452, 751, 543, 804, 818, 992, 889, 703, 611, 703, 605, 667, 667, 643,
      604, 735, 578, 507, 439, 676, 618, 556, 333, 778, 509, 509, 667, 611, 722, 833, 773, 660, 722, 722, 722, 667, 669, 885,
      567, 721, 667, 278, 276, 565, 1094, 1096, 877, 678, 724, 652, 737, 722, 719, 722, 567, 762, 667, 1010, 631, 724, 724, 678,
      721, 869, 737, 778, 737, 667, 722, 611, 652, 863, 693, 781, 703, 1005, 1019, 870, 979, 719, 721, 1031, 719, 556, 618, 615,
      447, 635, 563, 827, 528, 615, 615, 558, 635, 747, 604, 611, 604, 611, 556, 497, 556, 875, 556, 623, 581, 833, 861, 729,
      854, 615, 552, 854, 583, 563, 563, 611, 447, 552, 556, 278, 281, 278, 969, 906, 611, 558, 615, 556, 604, 1280, 778, 869,
      703, 1017, 796, 722, 556, 1005, 800, 997, 822, 1077, 980, 641, 541, 834, 753, 778, 611, 815, 646, 815, 646, 1403, 1217, 829,
      642, 1280, 901, 1280, 778, 722, 556, 630]],
    [0x48a, [758, 635, 719, 615, 667, 611, 548, 447, 569, 463, 703, 598, 1037, 842, 631, 528, 699, 569, 728, 604, 699, 574, 797, 648,
      782, 628, 1008, 790, 1126, 921, 968, 813, 722, 556, 611, 497, 672, 556, 672, 556, 712, 559, 906, 700, 746, 606, 740, 608,
      710, 611, 872, 694, 872, 694, 278, 1010, 827, 702, 598, 754, 635, 737, 604, 771, 627, 703, 581, 919, 795, 278, 722, 556,
      722, 556, 1000, 889, 667, 563, 734, 563, 734, 563, 1010, 827, 631, 528, 626, 543, 724, 615, 724, 615, 778, 611, 778, 611,
      778, 611, 721, 552, 652, 556, 652, 556, 652, 556, 703, 581, 567, 447, 979, 854, 569, 520, 694, 556, 693, 556]],
    [0x5be, [447]],
    [0x5c0, [299]],
    [0x5c3, [333]],
    [0x5c6, [386]],
    [0x5d0, [583, 576, 457, 550, 614, 273, 413, 616, 626, 273, 521, 491, 496, 611, 630, 273, 386, 613, 543, 594, 587, 500, 512, 573,
      521, 715, 673]],
    [0x5ef, [750, 546, 546, 546, 276, 504]],
    [0x20aa, [818]],
    [0x20b4, [667]],
    [0x20b9, [647, 647]],
    [0x20bd, [647]],
    [0x2116, [1115]],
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
/** An emoji, in thousandths of an em: what Chromium draws for each. */
const EMOJI_ADVANCE = 1250;

/**
 * Letters GC cannot measure, and its guess for each, in thousandths of an
 * em: the mean of everyday words in Chromium, regular and bold, with Arial
 * and with the Mac's system face (marks, which add nothing, not counted).
 */
const GUESSED: readonly (readonly [number, number, number])[] = [
  [0x0600, 0x06ff, 370], [0x0750, 0x077f, 370], [0x08a0, 0x08ff, 370], [0xfb50, 0xfdff, 370], [0xfe70, 0xfeff, 370], // Arabic
  [0x0900, 0x097f, 670], // Devanagari
  [0x0e00, 0x0e7f, 570], // Thai
];
/** Any other letter outside the table: more than any Latin letter but W and M. */
const UNKNOWN_ADVANCE = 700;

/** East Asian wide and full-width ranges, and pictographs drawn as text
 * (an emoji is measured as one first): a full em. */
function isWide(code: number): boolean {
  return (code >= 0x1100 && code <= 0x115f) || (code >= 0x2e80 && code <= 0xa4cf) || (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) || (code >= 0xfe30 && code <= 0xfe4f) || (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) || (code >= 0x1f000 && code <= 0x1faff) || (code >= 0x20000 && code <= 0x3fffd) ||
    (code >= 0x2600 && code <= 0x27bf);
}

/** True for the characters that draw nothing on their own: combining marks
 * and the zero-width joiners. */
function isZeroWidth(char: string): boolean {
  return /\p{M}/u.test(char) || char === '\u200d' || char === '\u200c' || char === '\ufe0f' || char === '\ufe0e';
}

/** A grapheme drawn as one emoji: one shown as an emoji by itself, a
 * pictograph asked to be one (U+FE0F), a skin tone, a flag's letter or a
 * keycap. */
const EMOJI = /\p{Emoji_Presentation}|\p{Extended_Pictographic}\ufe0f|\p{Emoji_Modifier}|\p{Regional_Indicator}|\u20e3/u;

const GRAPHEMES = new Intl.Segmenter('en', { granularity: 'grapheme' });

/** One character's advance in thousandths of an em, and whether GC knows it. */
function advanceOf(char: string, weight: DrawingFontWeight, family: DrawingFontFamily): readonly [number, boolean] {
  if (isZeroWidth(char)) return [0, true];
  const code = char.codePointAt(0) ?? 0;
  if (isWide(code)) return [1000, true];
  const measured = TABLES[weight].get(code);
  // Mono faces hold Latin, Greek and Cyrillic, each 0.6 em; other letters
  // come from another face.
  if (family === 'mono' && measured !== undefined && code < 0x0590) return [MONO_ADVANCE, true];
  if (measured !== undefined) return [measured, true];
  const guessed = GUESSED.find(([from, to]) => code >= from && code <= to);
  return [guessed?.[2] ?? UNKNOWN_ADVANCE, false];
}

/** How wide GC takes `text` to be, in the drawing's own units, at `size`
 * with `letterSpacing` added after each character drawn, and whether it
 * knows (`known: false`: a guess, written without `textLength`). */
export function measureText(text: string, size: number, weight: DrawingFontWeight, family: DrawingFontFamily, letterSpacing = 0): { readonly width: number; readonly known: boolean } {
  let thousandths = 0;
  let drawn = 0;
  let known = true;
  for (const { segment } of GRAPHEMES.segment(text)) {
    if (EMOJI.test(segment)) {
      thousandths += EMOJI_ADVANCE;
      drawn += 1;
      continue;
    }
    let width = 0;
    for (const char of segment) {
      const [advance, sure] = advanceOf(char, weight, family);
      width += advance;
      known &&= sure;
    }
    thousandths += width;
    if (width > 0) drawn += 1;
  }
  return { width: (thousandths / 1000) * size + drawn * letterSpacing, known };
}

/** How wide GC takes `text` to be: `measureText`'s width. */
export function textWidth(text: string, size: number, weight: DrawingFontWeight, family: DrawingFontFamily, letterSpacing = 0): number {
  return measureText(text, size, weight, family, letterSpacing).width;
}
