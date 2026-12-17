import { invisibleCharacterIn, isRefusedReasonCharacter } from '../notifications/owner-language.js';
import { measureText, type DrawingFontFamily, type DrawingFontWeight } from './drawing-type.js';

/**
 * Margo's drawn screens (#693 phase 5, docs/PLAN-ROOM.md "Pictures"). A
 * drawing is text from a model that a browser draws, so GC never passes it
 * on. Its own strict reader takes a small part of SVG (shapes, groups,
 * words), refuses everything else with every problem listed, and keeps only
 * the tree it understood. Every read writes the SVG anew from that tree:
 * each attribute from its parsed value, the words escaped, the colour names
 * turned into the theme's colours. That is the first lock; the second is
 * the page's, which shows a drawing only as an image (`<img>`), where a
 * browser runs nothing and loads nothing.
 *
 * GC also works out what it can of how the drawing looks, since Margo cannot
 * see it: words wider than their box or outside the view, shapes outside
 * the view, type too small to read, too little contrast in a theme. Plainly
 * wrong is a problem and the drawing is refused; what may be meant is a
 * hint. It reads the drawing's words in reading order for a screen reader.
 * Pure: no server imports.
 */

export const DRAWING_MAX_CHARS = 200_000;
export const DRAWING_MAX_ELEMENTS = 2_000;
export const DRAWING_MAX_DEPTH = 24;
/** The longest side of a drawing's view, in its own units. */
export const DRAWING_MAX_SIDE = 4_000;
export const PICTURE_TITLE_MAX_CHARS = 120;
export const PICTURE_DESCRIPTION_MAX_CHARS = 1_000;
/** Problems listed in a refusal; the rest are counted. Hints listed too. */
export const DRAWING_PROBLEMS_SHOWN = 20;
/** The widest a picture is shown beside the plan's words (a card, a
 * section, a reply): a drawing wider than this is shown smaller there. */
export const DRAWING_SHOWN_WIDTH = 560;
/** The widest the large view shows a drawing, on a computer: a wider one
 * is fitted to it; a taller one scrolls. */
export const DRAWING_LARGE_WIDTH = 1_280;
/** The smallest type, in screen pixels, that reads well. */
export const DRAWING_SMALLEST_TYPE = 11;
/** How much of the drawing's words GC keeps for a screen reader. */
export const DRAWING_READS_MAX_CHARS = 4_000;

const SVG_NS = 'http://www.w3.org/2000/svg';

export const DRAWING_ELEMENTS = ['svg', 'g', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'path', 'text', 'tspan', 'title', 'desc'] as const;
export type DrawingElementName = (typeof DRAWING_ELEMENTS)[number];
const SHAPES: ReadonlySet<string> = new Set(['rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'path']);

export const DRAWING_THEMES = ['light', 'dark'] as const;
export type DrawingTheme = (typeof DRAWING_THEMES)[number];

/**
 * The colour names, GC's own (web/src/styles/tokens.css), each with its
 * light and dark value: a drawing in names follows the owner's theme. Hex
 * colours are the product's own and stay as written. `on-colour` is the ink
 * that sits on yellow, green, blue, coral and purple, dark in both themes.
 */
export const DRAWING_PALETTE: Readonly<Record<string, Readonly<Record<DrawingTheme, string>>>> = {
  ink: { light: '#22304a', dark: '#e8ecf4' },
  muted: { light: '#5b6a84', dark: '#93a0b8' },
  paper: { light: '#faf6ef', dark: '#141a2b' },
  card: { light: '#ffffff', dark: '#1c2438' },
  soft: { light: '#fdf8ee', dark: '#182033' },
  line: { light: '#22304a', dark: '#313c58' },
  yellow: { light: '#ffd54a', dark: '#ffd54a' },
  green: { light: '#7ee08a', dark: '#6fd68a' },
  blue: { light: '#9ad7f5', dark: '#7cc4ef' },
  coral: { light: '#ffb3ba', dark: '#ff8f9c' },
  purple: { light: '#c9b8ff', dark: '#b7a3ff' },
  grey: { light: '#e8e3d8', dark: '#2a3350' },
  'on-colour': { light: '#22304a', dark: '#1a2236' },
};
export const DRAWING_COLOUR_NAMES: readonly string[] = Object.keys(DRAWING_PALETTE);

/** What the page shows a drawing on: GC's card colour. */
const BACKDROP = 'card';

/** The type a drawing may name: GC's own faces. `body` puts Arial and its
 * metric twin before the generic face, so a computer without the Mac's or
 * Windows's face draws one as wide as GC measured. */
export const DRAWING_FONT_STACKS: Readonly<Record<DrawingFontFamily, string>> = {
  body: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, 'Liberation Sans', sans-serif",
  mono: "ui-monospace, SFMono-Regular, Menlo, Consolas, 'DejaVu Sans Mono', monospace",
};

/** One thing GC found: where (`line 12 <text> “Add item”`) and what. */
export interface DrawingProblem {
  readonly path: string;
  readonly detail: string;
}

/** A drawing refused, with every problem found (twenty listed, the rest
 * counted). */
export class DrawingError extends Error {
  constructor(readonly problems: readonly DrawingProblem[], readonly count: number) {
    super(`the drawing has ${count === 1 ? 'a problem' : `${count} problems`}: ${problems.map((problem) => `${problem.path}: ${problem.detail}`).join('; ')}${count > problems.length ? `; and ${count - problems.length} more` : ''}`);
    this.name = 'DrawingError';
  }
}

/** A run of words, as GC keeps it. */
export interface DrawingText {
  readonly text: string;
}

export interface DrawingElement {
  readonly name: Exclude<DrawingElementName, 'svg' | 'title' | 'desc'>;
  /** Each attribute's value as GC understood it, in the order written. */
  readonly attrs: Readonly<Record<string, string>>;
  readonly children: readonly DrawingNode[];
}

export type DrawingNode = DrawingElement | DrawingText;

/** A drawing as GC keeps it: never the text it was sent. */
export interface Drawing {
  readonly format: 1;
  readonly title: string;
  readonly description: string;
  /** `x y width height`. */
  readonly viewBox: readonly [number, number, number, number];
  /** The look written on the `<svg>` itself, which its children inherit. */
  readonly attrs: Readonly<Record<string, string>>;
  readonly children: readonly DrawingNode[];
}

/** What a drawing that passed comes with. */
export interface CheckedDrawing {
  readonly drawing: Drawing;
  /** What may be meant but often is not: GC says so and keeps it. */
  readonly hints: readonly DrawingProblem[];
  /** Its words in reading order, one line each, for a screen reader. */
  readonly reads: readonly string[];
}

// ---------------------------------------------------------------------------
// Attribute grammars. Each returns the value GC keeps, or why it refuses.
// ---------------------------------------------------------------------------

type Grammar = (raw: string) => { readonly ok: string } | { readonly no: string };

const NUMBER_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
/** Coordinates and sizes stay within this, so no number reads oddly. */
const NUMBER_LIMIT = 1_000_000;

function numberOf(raw: string): number | null {
  const text = raw.trim();
  if (!NUMBER_RE.test(text)) return null;
  const value = Number(text);
  return Number.isFinite(value) && Math.abs(value) <= NUMBER_LIMIT ? value : null;
}

/** A number written as GC writes it: no exponent, at most four decimals. */
function writeNumber(value: number): string {
  const rounded = Math.round(value * 10_000) / 10_000;
  return Object.is(rounded, -0) ? '0' : String(rounded);
}

function numberList(raw: string): readonly number[] | null {
  const parts = raw.trim().split(/[\s,]+/).filter((part) => part !== '');
  const values = parts.map(numberOf);
  return values.some((value) => value === null) ? null : values as number[];
}

const number: Grammar = (raw) => {
  const value = numberOf(raw.replace(/px\s*$/, ''));
  return value === null ? { no: 'must be one number' } : { ok: writeNumber(value) };
};
const nonNegative: Grammar = (raw) => {
  const value = numberOf(raw.replace(/px\s*$/, ''));
  return value === null || value < 0 ? { no: 'must be a number of 0 or more' } : { ok: writeNumber(value) };
};
const positive: Grammar = (raw) => {
  const value = numberOf(raw.replace(/px\s*$/, ''));
  return value === null || value <= 0 ? { no: 'must be a number above 0' } : { ok: writeNumber(value) };
};
const length: Grammar = (raw) => {
  const text = raw.trim();
  if (text.endsWith('%')) {
    const value = numberOf(text.slice(0, -1));
    return value === null ? { no: 'must be a number, or a percentage of the view' } : { ok: `${writeNumber(value)}%` };
  }
  return number(text);
};
const nonNegativeLength: Grammar = (raw) => {
  const read = length(raw);
  return 'ok' in read && read.ok.startsWith('-') ? { no: 'must not be below 0' } : read;
};
const fraction: Grammar = (raw) => {
  const value = numberOf(raw);
  return value === null || value < 0 || value > 1 ? { no: 'must be a number from 0 to 1' } : { ok: writeNumber(value) };
};
function oneOf(...values: readonly string[]): Grammar {
  return (raw) => {
    const text = raw.trim();
    return values.includes(text) ? { ok: text } : { no: `must be one of ${values.join(', ')}` };
  };
}
const points: Grammar = (raw) => {
  const values = numberList(raw);
  if (values === null || values.length < 4 || values.length % 2 !== 0) return { no: 'must be pairs of numbers, at least two points' };
  return { ok: values.map(writeNumber).join(' ') };
};
const dashes: Grammar = (raw) => {
  if (raw.trim() === 'none') return { ok: 'none' };
  const values = numberList(raw);
  if (values === null || values.length === 0 || values.some((value) => value < 0)) return { no: 'must be numbers of 0 or more, or none' };
  return { ok: values.map(writeNumber).join(' ') };
};
const PATH_CHARACTERS = /^[MmZzLlHhVvCcSsQqTtAa0-9eE.,+\-\s]*$/;
const path: Grammar = (raw) => {
  const text = raw.trim().replace(/\s+/g, ' ');
  if (!PATH_CHARACTERS.test(text)) return { no: 'may hold only path commands (M, L, H, V, C, S, Q, T, A, Z, in either case) and numbers' };
  if (!/^[Mm]/.test(text)) return { no: 'must start with a move (M or m)' };
  return { ok: text };
};
const TRANSFORM_ARITY: Readonly<Record<string, readonly number[]>> = {
  matrix: [6], translate: [1, 2], scale: [1, 2], rotate: [1, 3], skewX: [1], skewY: [1],
};
const transform: Grammar = (raw) => {
  const step = /\s*(matrix|translate|scale|rotate|skewX|skewY)\s*\(([^()]*)\)\s*,?/y;
  const parts: string[] = [];
  let at = 0;
  const text = raw.trim();
  while (at < text.length) {
    step.lastIndex = at;
    const match = step.exec(text);
    if (match === null) return { no: 'must be translate, scale, rotate, skewX, skewY or matrix, each with numbers in brackets' };
    const values = numberList(match[2] ?? '');
    const name = match[1] ?? '';
    if (values === null || !(TRANSFORM_ARITY[name] ?? []).includes(values.length)) return { no: `${name}(…) takes ${(TRANSFORM_ARITY[name] ?? []).join(' or ')} numbers` };
    parts.push(`${name}(${values.map(writeNumber).join(' ')})`);
    at = step.lastIndex;
  }
  return parts.length === 0 ? { no: 'is empty' } : { ok: parts.join(' ') };
};
const paint: Grammar = (raw) => {
  const text = raw.trim();
  if (text === 'none') return { ok: 'none' };
  if (Object.hasOwn(DRAWING_PALETTE, text)) return { ok: text };
  if (/^#[0-9a-fA-F]{3}$/.test(text)) return { ok: `#${[...text.slice(1)].map((digit) => digit + digit).join('').toLowerCase()}` };
  if (/^#[0-9a-fA-F]{6}$/.test(text)) return { ok: text.toLowerCase() };
  return { no: `must be a colour name (${DRAWING_COLOUR_NAMES.join(', ')}), #rgb or #rrggbb, or none; url(…) and other references are not allowed` };
};
const fontWeight: Grammar = (raw) => {
  const text = raw.trim();
  return ['normal', 'bold', '100', '200', '300', '400', '500', '600', '700', '800', '900'].includes(text)
    ? { ok: text } : { no: 'must be normal, bold or 100 to 900 in hundreds' };
};
const fontFamily: Grammar = (raw) => {
  const text = raw.trim();
  return text === 'body' || text === 'mono' ? { ok: text } : { no: 'must be body (GC\'s own type) or mono (for code and commands): a drawing shows only those' };
};

/** Every attribute a drawing element may carry, with its grammar. */
const ATTRIBUTES: Readonly<Record<string, Grammar>> = {
  x: length, y: length, dx: number, dy: number,
  width: nonNegativeLength, height: nonNegativeLength,
  rx: nonNegative, ry: nonNegative, r: nonNegative,
  cx: length, cy: length, x1: length, y1: length, x2: length, y2: length,
  points, d: path, transform,
  fill: paint, stroke: paint,
  'stroke-width': nonNegative, 'stroke-dasharray': dashes,
  'stroke-linecap': oneOf('butt', 'round', 'square'), 'stroke-linejoin': oneOf('miter', 'round', 'bevel'),
  opacity: fraction, 'fill-opacity': fraction, 'stroke-opacity': fraction,
  'fill-rule': oneOf('nonzero', 'evenodd'),
  'font-size': positive, 'font-weight': fontWeight, 'font-family': fontFamily, 'font-style': oneOf('normal', 'italic'),
  'text-anchor': oneOf('start', 'middle', 'end'),
  'dominant-baseline': oneOf('auto', 'alphabetic', 'middle', 'central', 'hanging'),
  'letter-spacing': number, 'text-decoration': oneOf('none', 'underline', 'line-through'),
};
export const DRAWING_ATTRIBUTES: readonly string[] = Object.keys(ATTRIBUTES);
/** The look, inherited by everything inside: allowed on the `<svg>` too. */
const INHERITED = new Set(['fill', 'stroke', 'stroke-width', 'stroke-dasharray', 'stroke-linecap', 'stroke-linejoin', 'fill-opacity', 'stroke-opacity',
  'fill-rule', 'font-size', 'font-weight', 'font-family', 'font-style', 'text-anchor', 'dominant-baseline', 'letter-spacing']);
/** On `<text>` and `<tspan>` a position is one number: GC measures each
 * line, so a line of its own is a `<tspan>` of its own. */
const SINGLE_POSITION = new Set(['x', 'y', 'dx', 'dy']);

const ELEMENT_WHY: Readonly<Record<string, string>> = {
  script: 'it runs code',
  style: 'a drawing has no stylesheet: write the look as attributes (fill="yellow", font-size="14")',
  foreignObject: 'it carries a web page inside the drawing: draw it with shapes and <text>',
  image: 'it loads a file from elsewhere: draw it, or post the picture as one of its own',
  use: 'it copies another part by reference: draw each part where it goes',
  a: 'links lead out of the drawing',
  iframe: 'it carries another page', video: 'it plays another file', audio: 'it plays another file', canvas: 'it carries other content',
  animate: 'a drawing does not move', animateTransform: 'a drawing does not move', animateMotion: 'a drawing does not move', set: 'a drawing does not move',
  defs: 'nothing in a drawing is defined to be used elsewhere: draw each part where it goes',
  symbol: 'nothing in a drawing is defined to be used elsewhere: draw each part where it goes',
  linearGradient: 'use flat colours: a gradient is referenced by id', radialGradient: 'use flat colours: a gradient is referenced by id',
  pattern: 'use flat colours: a pattern is referenced by id', filter: 'draw a shadow as a shape behind: a filter is referenced by id',
  mask: 'draw only what shows: a mask is referenced by id', clipPath: 'draw only what shows: a clip is referenced by id',
  marker: 'draw an arrowhead as a small path: a marker is referenced by id',
  switch: 'a drawing shows one thing', view: 'a drawing has one view', cursor: 'a drawing has no pointer', font: 'type is body or mono',
};

function attributeWhy(name: string): string {
  if (/^on/i.test(name)) return 'event handlers run code';
  if (name === 'href' || name.endsWith(':href')) return 'it points outside the drawing';
  if (name === 'style') return 'write each property as an attribute of its own (fill="yellow", not style="fill:…")';
  if (name === 'class') return 'a drawing has no stylesheet: write the look as attributes';
  if (name === 'id') return 'nothing in a drawing refers to another part, so it needs no id';
  if (name.includes(':')) return 'other namespaces are not allowed';
  return `it is not one of the attributes a drawing may use (${DRAWING_ATTRIBUTES.join(', ')})`;
}

// ---------------------------------------------------------------------------
// The reader.
// ---------------------------------------------------------------------------

class Problems {
  readonly list: DrawingProblem[] = [];
  count = 0;
  add(path: string, detail: string): void {
    this.count += 1;
    if (this.list.length < DRAWING_PROBLEMS_SHOWN) this.list.push({ path, detail });
  }
}

interface ReadElement {
  readonly name: string;
  readonly line: number;
  readonly attrs: Map<string, string>;
  readonly children: (ReadElement | { text: string; readonly line: number })[];
  /** Refused: kept only to match its closing tag. */
  readonly refused: boolean;
}

const NAME = /[A-Za-z_][\w.:-]*/y;
const ATTRIBUTE_NAME = /[^\s=/>"'<]+/y;
const SPACE = /\s*/y;
const ENTITY = /&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|lt|gt|amp|quot|apos);/y;
const NAMED: Readonly<Record<string, string>> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

/** Stops the read: what follows can no longer be told apart. */
class Unreadable extends Error {}

function readSource(source: string, problems: Problems): ReadElement | null {
  const lineStarts = [0];
  for (let index = 0; index < source.length; index += 1) if (source.charCodeAt(index) === 10) lineStarts.push(index + 1);
  const lineOf = (index: number): number => {
    let low = 0;
    let high = lineStarts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if ((lineStarts[middle] ?? 0) <= index) low = middle;
      else high = middle - 1;
    }
    return low + 1;
  };
  const at = (index: number): string => `line ${lineOf(index)}`;
  const stop = (index: number, detail: string): never => {
    problems.add(at(index), `${detail}; GC stopped reading there`);
    throw new Unreadable();
  };

  /** A value's characters: the five XML entities and numeric references
   * read, and nothing that hides or turns text. */
  const decode = (raw: string, index: number, what: string): string => {
    let out = '';
    let from = 0;
    for (let amp = raw.indexOf('&'); amp >= 0; amp = raw.indexOf('&', from)) {
      out += raw.slice(from, amp);
      ENTITY.lastIndex = amp;
      const match = ENTITY.exec(raw);
      if (match === null) {
        problems.add(at(index), `${what} has “&” that is not &lt;, &gt;, &amp;, &quot;, &apos; or a numeric reference such as &#8217;: write & as &amp;`);
        from = amp + 1;
        continue;
      }
      const name = match[1] ?? '';
      if (name.startsWith('#')) {
        const code = name.startsWith('#x') ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10);
        if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) problems.add(at(index), `${what} has &${name}; which is no character`);
        else out += String.fromCodePoint(code);
      } else {
        out += NAMED[name] ?? '';
      }
      from = ENTITY.lastIndex;
    }
    out += raw.slice(from);
    for (const char of out) {
      const code = char.codePointAt(0) ?? 0;
      if (code === 0x0d) continue;
      // Not characters XML allows (XML 1.0, Char): what GC wrote with one
      // would not be well-formed, and every browser would show it broken.
      if (code === 0xfffe || code === 0xffff || (code >= 0xd800 && code <= 0xdfff)) {
        problems.add(at(index), `${what} has U+${code.toString(16).toUpperCase()}, which is no character XML allows`);
        break;
      }
      if (isRefusedReasonCharacter(code)) {
        problems.add(at(index), `${what} has a control or text-direction character (U+${code.toString(16).toUpperCase().padStart(4, '0')})`);
        break;
      }
    }
    const invisible = invisibleCharacterIn(out);
    if (invisible !== null) problems.add(at(index), `${what} has ${invisible}: invisible and text-direction characters change what the owner reads, so leave it out`);
    return out;
  };

  let index = 0;
  if (source.charCodeAt(0) === 0xfeff) index = 1;
  if (source.startsWith('<?xml', index) && /[\s?]/.test(source[index + 5] ?? '')) {
    const end = source.indexOf('?>', index);
    if (end < 0) {
      problems.add(at(index), 'the XML declaration is not closed with ?>; GC stopped reading there');
      return null;
    }
    const declaration = source.slice(index + 5, end);
    if (!/^\s+version\s*=\s*(["'])1\.0\1(?:\s+encoding\s*=\s*(["'])utf-8\2)?(?:\s+standalone\s*=\s*(["'])(?:yes|no)\3)?\s*$/i.test(declaration)) {
      problems.add(at(index), 'the XML declaration may say only version 1.0, encoding UTF-8 and standalone');
    }
    index = end + 2;
  }

  const stack: ReadElement[] = [];
  let root: ReadElement | null = null;
  let elements = 0;
  let tooMany = false;
  let tooDeep = false;
  const titles = { title: 0, desc: 0 };

  const text = (raw: string, start: number): void => {
    const top = stack.at(-1);
    if (top === undefined) {
      if (raw.trim() !== '') problems.add(at(start), 'there are words outside the <svg> element');
      return;
    }
    if (stack.some((element) => element.refused)) return;
    const value = decode(raw, start, 'the words');
    if (top.name === 'text' || top.name === 'tspan' || top.name === 'title' || top.name === 'desc') {
      // Words a comment split are one run again: a comment never makes a
      // run of its own, so the runs GC writes are bounded by the elements.
      const last = top.children.at(-1);
      if (last !== undefined && 'text' in last) {
        last.text += value;
        return;
      }
      // Each run is written out as its own, so it counts as an element.
      if (elements >= DRAWING_MAX_ELEMENTS) {
        if (!tooMany) problems.add(at(start), `a drawing holds at most ${DRAWING_MAX_ELEMENTS} elements and runs of words: draw less, or split it into two drawings`);
        tooMany = true;
        return;
      }
      elements += 1;
      top.children.push({ text: value, line: lineOf(start) });
      return;
    }
    if (value.trim() !== '') problems.add(at(start), `words directly inside <${top.name}> are not drawn: put them in a <text>`);
  };

  const open = (start: number): void => {
    let cursor = start + 1;
    NAME.lastIndex = cursor;
    const named = NAME.exec(source);
    if (named === null) stop(start, 'a “<” must start a tag: in words write &lt;');
    const name = named![0];
    cursor = NAME.lastIndex;
    const attributes: { name: string; raw: string; at: number }[] = [];
    let selfClosing = false;
    for (;;) {
      SPACE.lastIndex = cursor;
      const spaced = (SPACE.exec(source)?.[0].length ?? 0) > 0;
      cursor = SPACE.lastIndex;
      if (source.startsWith('/>', cursor)) {
        selfClosing = true;
        cursor += 2;
        break;
      }
      if (source[cursor] === '>') {
        cursor += 1;
        break;
      }
      if (cursor >= source.length) stop(start, `<${name}> is not closed with >`);
      if (!spaced) stop(cursor, `in <${name}>, attributes are separated by spaces`);
      ATTRIBUTE_NAME.lastIndex = cursor;
      const attribute = ATTRIBUTE_NAME.exec(source);
      if (attribute === null) stop(cursor, `in <${name}>, an attribute name is missing`);
      const attributeName = attribute![0];
      const attributeAt = cursor;
      cursor = ATTRIBUTE_NAME.lastIndex;
      SPACE.lastIndex = cursor;
      SPACE.exec(source);
      cursor = SPACE.lastIndex;
      if (source[cursor] !== '=') stop(cursor, `in <${name}>, ${attributeName} has no value: write ${attributeName}="…"`);
      cursor += 1;
      SPACE.lastIndex = cursor;
      SPACE.exec(source);
      cursor = SPACE.lastIndex;
      const quote = source[cursor];
      if (quote !== '"' && quote !== "'") stop(cursor, `in <${name}>, the value of ${attributeName} is not in quotes`);
      const end = source.indexOf(quote!, cursor + 1);
      if (end < 0) stop(cursor, `in <${name}>, the value of ${attributeName} is never closed`);
      const raw = source.slice(cursor + 1, end);
      if (raw.includes('<')) problems.add(at(cursor), `in <${name}>, the value of ${attributeName} has “<”: write &lt;`);
      attributes.push({ name: attributeName, raw, at: attributeAt });
      cursor = end + 1;
    }
    const parent = stack.at(-1);
    const inRefused = stack.some((element) => element.refused);
    const why = refusal(name, parent, stack.length);
    const refused = inRefused || why !== null || tooMany || tooDeep;
    if (!inRefused && why !== null) problems.add(at(start), why);
    if (!refused && elements >= DRAWING_MAX_ELEMENTS) {
      tooMany = true;
      problems.add(at(start), `a drawing holds at most ${DRAWING_MAX_ELEMENTS} elements: draw less, or split it into two drawings`);
    }
    if (!refused && stack.length >= DRAWING_MAX_DEPTH) {
      tooDeep = true;
      problems.add(at(start), `a drawing nests at most ${DRAWING_MAX_DEPTH} elements deep`);
    }
    const element: ReadElement = { name, line: lineOf(start), attrs: new Map(), children: [], refused: refused || tooMany || tooDeep };
    if (!element.refused) {
      elements += 1;
      if (name === 'title' || name === 'desc') titles[name] += 1;
      for (const attribute of attributes) {
        const where = `in <${name}>, ${attribute.name}`;
        if (element.attrs.has(attribute.name)) {
          problems.add(at(attribute.at), `${where} is written twice`);
          continue;
        }
        const value = decode(attribute.raw, attribute.at, where);
        const kept = readAttribute(name, attribute.name, value, parent === undefined);
        if ('no' in kept) problems.add(at(attribute.at), `${where} ${kept.no}`);
        else if (kept.ok !== null) element.attrs.set(attribute.name, kept.ok);
      }
      if (parent === undefined) {
        if (root !== null) problems.add(at(start), 'a drawing is one <svg> element: nothing may follow it');
        else root = element;
      } else {
        parent.children.push(element);
      }
    }
    if (!selfClosing) stack.push(element);
    index = cursor;
  };

  const close = (start: number): void => {
    const match = /<\/([^\s>]+)\s*>/y;
    match.lastIndex = start;
    const read = match.exec(source);
    if (read === null) stop(start, 'a closing tag is not written </name>');
    const name = read![1] ?? '';
    const top = stack.pop();
    if (top === undefined) stop(start, `</${name}> closes nothing`);
    if (top!.name !== name) stop(start, `</${name}> does not close <${top!.name}> from line ${top!.line}`);
    index = match.lastIndex;
  };

  try {
    while (index < source.length) {
      const lt = source.indexOf('<', index);
      const end = lt < 0 ? source.length : lt;
      if (end > index) {
        text(source.slice(index, end), index);
        index = end;
        continue;
      }
      if (source.startsWith('<!--', index)) {
        const close = source.indexOf('-->', index + 4);
        if (close < 0) stop(index, 'a comment is not closed with -->');
        if (source.slice(index + 4, close).includes('--')) problems.add(at(index), 'a comment may not hold “--”');
        index = close + 3;
        continue;
      }
      if (source.startsWith('<![CDATA[', index)) {
        problems.add(at(index), 'CDATA is not allowed: write the words as text, with &lt; and &amp; for < and &');
        const close = source.indexOf(']]>', index);
        if (close < 0) stop(index, 'the CDATA is never closed');
        index = close + 3;
        continue;
      }
      if (source.startsWith('<!', index)) {
        problems.add(at(index), 'DOCTYPE and entity declarations are not allowed: a drawing is plain SVG with nothing declared');
        const bracket = source.indexOf('[', index);
        const angle = source.indexOf('>', index);
        if (angle < 0) stop(index, 'the declaration is never closed');
        const closeAt = bracket >= 0 && bracket < angle ? source.indexOf(']>', bracket) : angle - 1;
        if (closeAt < 0) stop(index, 'the declaration is never closed');
        index = closeAt + 2;
        continue;
      }
      if (source.startsWith('<?', index)) {
        problems.add(at(index), 'processing instructions are not allowed; only the XML declaration, at the very start');
        const close = source.indexOf('?>', index);
        if (close < 0) stop(index, 'the processing instruction is never closed');
        index = close + 2;
        continue;
      }
      if (source.startsWith('</', index)) {
        close(index);
        continue;
      }
      open(index);
    }
    const left = stack.at(-1);
    if (left !== undefined) problems.add(`line ${left.line}`, `<${left.name}> is never closed`);
  } catch (error) {
    if (!(error instanceof Unreadable)) throw error;
  }
  if (root === null) {
    if (problems.count === 0) problems.add('line 1', 'there is no <svg> element: a drawing is one <svg viewBox="…"> with shapes and words in it');
    return null;
  }
  const svg = root as ReadElement;
  if (titles.title === 0) problems.add(`line ${svg.line}`, `the <svg> needs a <title>: one line, at most ${PICTURE_TITLE_MAX_CHARS} characters, naming what is drawn`);
  if (titles.title > 1) problems.add(`line ${svg.line}`, `the <svg> has ${titles.title} <title> elements: a drawing has one <title>, naming what is drawn`);
  if (titles.desc === 0) problems.add(`line ${svg.line}`, `the <svg> needs a <desc>: what the screen is for, at most ${PICTURE_DESCRIPTION_MAX_CHARS} characters`);
  if (titles.desc > 1) problems.add(`line ${svg.line}`, `the <svg> has ${titles.desc} <desc> elements: a drawing has one <desc>, saying what the screen is for`);
  if (!svg.attrs.has('viewBox')) problems.add(`line ${svg.line}`, 'the <svg> needs a viewBox="0 0 <width> <height>"');
  return svg;
}

/** Why an element may not be where it is; null when it may. */
function refusal(name: string, parent: ReadElement | undefined, depth: number): string | null {
  if (name.includes(':')) return `<${name}>: other namespaces are not allowed`;
  if (!(DRAWING_ELEMENTS as readonly string[]).includes(name)) {
    return `<${name}> is not allowed: ${ELEMENT_WHY[name] ?? `a drawing uses only ${DRAWING_ELEMENTS.filter((element) => element !== 'svg').map((element) => `<${element}>`).join(', ')}`}`;
  }
  if (parent === undefined) return name === 'svg' ? null : `a drawing starts with <svg viewBox="…">, not <${name}>`;
  if (name === 'svg') return 'an <svg> inside the drawing is not allowed: group with <g>';
  if (name === 'title' || name === 'desc') {
    return depth === 1 ? null : `<${name}> goes only directly inside the <svg>, once, for the whole drawing`;
  }
  if (parent.name === 'title' || parent.name === 'desc') return `<${parent.name}> holds only words`;
  if (name === 'tspan') return parent.name === 'text' || parent.name === 'tspan' ? null : '<tspan> goes inside a <text>';
  if (parent.name === 'text' || parent.name === 'tspan') return `<${parent.name}> holds only words and <tspan>`;
  if (SHAPES.has(parent.name)) return `<${parent.name}> holds nothing: close it with />`;
  return null;
}

/** The value GC keeps for one attribute; null for one read and set aside
 * (the root's own width, height, version and namespace). */
function readAttribute(element: string, name: string, value: string, isRoot: boolean): { readonly ok: string | null } | { readonly no: string } {
  if (element === 'title' || element === 'desc') return { no: 'is not allowed: a title and a description carry only words' };
  if (isRoot) {
    if (name === 'xmlns') return value.trim() === SVG_NS ? { ok: null } : { no: `must be ${SVG_NS}` };
    if (name === 'version') return { ok: null };
    if (name === 'viewBox') {
      const values = numberList(value);
      if (values === null || values.length !== 4) return { no: 'must be four numbers: x y width height' };
      const [, , width, height] = values as [number, number, number, number];
      if (width <= 0 || height <= 0) return { no: 'needs a width and a height above 0' };
      if (width > DRAWING_MAX_SIDE || height > DRAWING_MAX_SIDE) return { no: `is at most ${DRAWING_MAX_SIDE} a side` };
      return { ok: values.map(writeNumber).join(' ') };
    }
    if (name === 'width' || name === 'height') {
      const read = nonNegativeLength(value);
      return 'no' in read ? read : { ok: null };
    }
    if (!INHERITED.has(name) && name !== 'opacity') return { no: `is not allowed on the <svg>: ${Object.hasOwn(ATTRIBUTES, name) ? 'put it on a shape or a <g>' : attributeWhy(name)}` };
  }
  if (name === 'xmlns') return value.trim() === SVG_NS ? { ok: null } : { no: `must be ${SVG_NS}` };
  const grammar = Object.hasOwn(ATTRIBUTES, name) ? ATTRIBUTES[name] : undefined;
  if (grammar === undefined) return { no: `is not allowed: ${attributeWhy(name)}` };
  if ((element === 'text' || element === 'tspan') && SINGLE_POSITION.has(name)) {
    const read = number(value);
    return 'no' in read ? { no: 'must be one number: start a <tspan> for each line' } : read;
  }
  return grammar(value);
}

// ---------------------------------------------------------------------------
// Words: one space between words, none where a line starts or ends.
// ---------------------------------------------------------------------------

interface MutableElement {
  readonly name: DrawingElement['name'];
  readonly attrs: Record<string, string>;
  readonly children: (MutableElement | { text: string })[];
}

/** A `<tspan>` with its own x or y starts a new line. */
function startsLine(element: MutableElement): boolean {
  return element.name === 'tspan' && (element.attrs['x'] !== undefined || element.attrs['y'] !== undefined);
}

/** Within one `<text>`, the words as a browser draws them: runs of blanks
 * as one space, none at the start or end of a line, and a run left empty
 * dropped. GC writes them so, and measures them so. */
function settleWords(text: MutableElement): void {
  const runs: { node: { text: string }; parent: MutableElement; lineStart: boolean }[] = [];
  let lineStart = true;
  const walk = (element: MutableElement): void => {
    for (const child of element.children) {
      if ('text' in child) {
        runs.push({ node: child, parent: element, lineStart });
        lineStart = false;
      } else {
        if (startsLine(child)) lineStart = true;
        walk(child);
      }
    }
  };
  walk(text);
  let endsInSpace = true;
  for (const run of runs) {
    let value = run.node.text.replace(/[\t\n\r ]+/g, ' ');
    if (run.lineStart) endsInSpace = true;
    if (endsInSpace && value.startsWith(' ')) value = value.slice(1);
    run.node.text = value;
    if (value !== '') endsInSpace = value.endsWith(' ');
  }
  for (let at = 0; at < runs.length; at += 1) {
    const next = runs.slice(at + 1).find((run) => run.node.text !== '' || run.lineStart);
    if (next === undefined || next.lineStart) runs[at]!.node.text = runs[at]!.node.text.replace(/ +$/, '');
  }
  const prune = (element: MutableElement): void => {
    for (let at = element.children.length - 1; at >= 0; at -= 1) {
      const child = element.children[at]!;
      if ('text' in child) {
        if (child.text === '') element.children.splice(at, 1);
      } else {
        prune(child);
      }
    }
  };
  prune(text);
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

// ---------------------------------------------------------------------------
// The layout GC works out: positions, sizes, colours, in the view's units.
// ---------------------------------------------------------------------------

type Matrix = readonly [number, number, number, number, number, number];
const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

function multiply(m: Matrix, n: Matrix): Matrix {
  return [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
}

function matrixOf(value: string): Matrix {
  let result: Matrix = IDENTITY;
  for (const match of value.matchAll(/(matrix|translate|scale|rotate|skewX|skewY)\(([^)]*)\)/g)) {
    const args = (match[2] ?? '').split(' ').map(Number);
    const [a = 0, b = 0, c = 0] = args;
    let step: Matrix = IDENTITY;
    switch (match[1]) {
      case 'matrix': step = args as unknown as Matrix; break;
      case 'translate': step = [1, 0, 0, 1, a, args.length > 1 ? b : 0]; break;
      case 'scale': step = [a, 0, 0, args.length > 1 ? b : a, 0, 0]; break;
      case 'rotate': {
        const rad = (a * Math.PI) / 180;
        const rotation: Matrix = [Math.cos(rad), Math.sin(rad), -Math.sin(rad), Math.cos(rad), 0, 0];
        step = args.length === 3 ? multiply(multiply([1, 0, 0, 1, b, c], rotation), [1, 0, 0, 1, -b, -c]) : rotation;
        break;
      }
      case 'skewX': step = [1, 0, Math.tan((a * Math.PI) / 180), 1, 0, 0]; break;
      case 'skewY': step = [1, Math.tan((a * Math.PI) / 180), 0, 1, 0, 0]; break;
      default: break;
    }
    result = multiply(result, step);
  }
  return result;
}

interface Box {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

function boxOf(points: readonly (readonly [number, number])[], matrix: Matrix): Box | null {
  if (points.length === 0) return null;
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const [x, y] of points) {
    const px = matrix[0] * x + matrix[2] * y + matrix[4];
    const py = matrix[1] * x + matrix[3] * y + matrix[5];
    left = Math.min(left, px);
    right = Math.max(right, px);
    top = Math.min(top, py);
    bottom = Math.max(bottom, py);
  }
  return { left, top, right, bottom };
}

function corners(left: number, top: number, right: number, bottom: number): readonly (readonly [number, number])[] {
  return [[left, top], [right, top], [left, bottom], [right, bottom]];
}

/** Every point a path passes or pulls towards: its bounds hold the path. */
function pathPoints(d: string): readonly (readonly [number, number])[] {
  const tokens = d.match(/[MmZzLlHhVvCcSsQqTtAa]|[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/g) ?? [];
  const points: [number, number][] = [];
  let x = 0;
  let y = 0;
  let startX = 0;
  let startY = 0;
  let command = '';
  let at = 0;
  const next = (): number => Number(tokens[at++] ?? 0);
  const isNumber = (): boolean => at < tokens.length && !/^[A-Za-z]$/.test(tokens[at] ?? '');
  while (at < tokens.length) {
    if (!isNumber()) command = tokens[at++] ?? '';
    const relative = command === command.toLowerCase();
    const upper = command.toUpperCase();
    if (upper === 'Z') {
      x = startX;
      y = startY;
      if (!isNumber()) continue;
    }
    if (!isNumber()) continue;
    const ox = relative ? x : 0;
    const oy = relative ? y : 0;
    switch (upper) {
      case 'M': x = ox + next(); y = oy + next(); startX = x; startY = y; points.push([x, y]); command = relative ? 'l' : 'L'; break;
      case 'L': case 'T': x = ox + next(); y = oy + next(); points.push([x, y]); break;
      case 'H': x = ox + next(); points.push([x, y]); break;
      case 'V': y = oy + next(); points.push([x, y]); break;
      case 'C': points.push([ox + next(), oy + next()], [ox + next(), oy + next()]); x = ox + next(); y = oy + next(); points.push([x, y]); break;
      case 'S': case 'Q': points.push([ox + next(), oy + next()]); x = ox + next(); y = oy + next(); points.push([x, y]); break;
      case 'A': {
        const rx = Math.abs(next());
        const ry = Math.abs(next());
        next(); next(); next();
        const fromX = x;
        const fromY = y;
        x = ox + next();
        y = oy + next();
        // The arc stays within its radii of either end.
        points.push([fromX - rx, fromY - ry], [fromX + rx, fromY + ry], [x - rx, y - ry], [x + rx, y + ry], [x, y]);
        break;
      }
      default: at += 1; break;
    }
  }
  return points;
}

interface Look {
  readonly fill: string;
  readonly stroke: string;
  readonly strokeWidth: number;
  readonly opacity: number;
  readonly fillOpacity: number;
  readonly strokeOpacity: number;
  readonly linecap: string;
  readonly size: number;
  readonly weight: DrawingFontWeight;
  readonly family: DrawingFontFamily;
  readonly anchor: string;
  readonly baseline: string;
  readonly spacing: number;
  readonly matrix: Matrix;
}

function lookOf(attrs: Readonly<Record<string, string>>, parent: Look): Look {
  const weight = attrs['font-weight'];
  return {
    fill: attrs['fill'] ?? parent.fill,
    stroke: attrs['stroke'] ?? parent.stroke,
    strokeWidth: attrs['stroke-width'] === undefined ? parent.strokeWidth : Number(attrs['stroke-width']),
    opacity: parent.opacity * (attrs['opacity'] === undefined ? 1 : Number(attrs['opacity'])),
    fillOpacity: attrs['fill-opacity'] === undefined ? parent.fillOpacity : Number(attrs['fill-opacity']),
    strokeOpacity: attrs['stroke-opacity'] === undefined ? parent.strokeOpacity : Number(attrs['stroke-opacity']),
    linecap: attrs['stroke-linecap'] ?? parent.linecap,
    size: attrs['font-size'] === undefined ? parent.size : Number(attrs['font-size']),
    weight: weight === undefined ? parent.weight : weight === 'bold' || Number(weight) >= 600 ? 'bold' : 'regular',
    family: (attrs['font-family'] as DrawingFontFamily | undefined) ?? parent.family,
    anchor: attrs['text-anchor'] ?? parent.anchor,
    baseline: attrs['dominant-baseline'] ?? parent.baseline,
    spacing: attrs['letter-spacing'] === undefined ? parent.spacing : Number(attrs['letter-spacing']),
    matrix: attrs['transform'] === undefined ? parent.matrix : multiply(parent.matrix, matrixOf(attrs['transform'])),
  };
}

/** One painted shape, in paint order. */
interface Painted {
  readonly element: DrawingElement;
  readonly box: Box;
  readonly look: Look;
  /** The shape's stroked segments (line, path, points, outline), in view
   * coordinates, when its stroke paints. */
  readonly segments?: readonly (readonly [number, number, number, number])[];
}

/** One line of words: what it says, where it stands, and its runs. */
interface Line {
  readonly element: DrawingElement;
  readonly text: string;
  readonly box: Box;
  /** The anchor's point, in the view: where its box is looked for. */
  readonly anchorX: number;
  readonly middleY: number;
  readonly look: Look;
  /** Shapes painted before it. */
  readonly under: number;
  /** The scale from its own units to the view's. */
  readonly scale: number;
  /** Its width is GC's guess (letters it cannot measure): what depends on
   * the width is a hint at most. */
  readonly guessed: boolean;
}

interface Layout {
  readonly painted: readonly Painted[];
  readonly lines: readonly Line[];
  /** Each run's width, as GC writes it into `textLength`. */
  readonly widths: ReadonlyMap<DrawingText, number>;
  /** The runs whose width GC only guessed: written without `textLength`. */
  readonly guessed: ReadonlySet<DrawingText>;
}

function percentOf(value: string | undefined, of: number): number {
  if (value === undefined) return 0;
  return value.endsWith('%') ? (Number(value.slice(0, -1)) / 100) * of : Number(value);
}

function rootLook(drawing: Drawing): Look {
  return lookOf(drawing.attrs, {
    fill: 'ink', stroke: 'none', strokeWidth: 1, opacity: 1, fillOpacity: 1, strokeOpacity: 1, linecap: 'butt', size: 16, weight: 'regular', family: 'body',
    anchor: 'start', baseline: 'auto', spacing: 0, matrix: IDENTITY,
  });
}

function layOut(drawing: Drawing): Layout {
  const [, , viewWidth, viewHeight] = drawing.viewBox;
  const painted: Painted[] = [];
  const lines: Line[] = [];
  const widths = new Map<DrawingText, number>();
  const guessed = new Set<DrawingText>();

  const shapeBox = (element: DrawingElement, look: Look): Box | null => {
    const a = element.attrs;
    const half = look.stroke === 'none' ? 0 : look.strokeWidth / 2;
    const n = (key: string, of: number): number => percentOf(a[key], of);
    let local: readonly (readonly [number, number])[] = [];
    switch (element.name) {
      case 'rect': {
        const x = n('x', viewWidth);
        const y = n('y', viewHeight);
        local = corners(x - half, y - half, x + n('width', viewWidth) + half, y + n('height', viewHeight) + half);
        break;
      }
      case 'circle': {
        const r = n('r', viewWidth) + half;
        local = corners(n('cx', viewWidth) - r, n('cy', viewHeight) - r, n('cx', viewWidth) + r, n('cy', viewHeight) + r);
        break;
      }
      case 'ellipse': {
        const rx = n('rx', viewWidth) + half;
        const ry = n('ry', viewHeight) + half;
        local = corners(n('cx', viewWidth) - rx, n('cy', viewHeight) - ry, n('cx', viewWidth) + rx, n('cy', viewHeight) + ry);
        break;
      }
      case 'line':
        local = [[n('x1', viewWidth) - half, n('y1', viewHeight) - half], [n('x2', viewWidth) + half, n('y2', viewHeight) + half],
          [n('x1', viewWidth) + half, n('y1', viewHeight) + half], [n('x2', viewWidth) - half, n('y2', viewHeight) - half]];
        break;
      case 'polyline':
      case 'polygon': {
        const values = (a['points'] ?? '').split(' ').map(Number);
        const list: [number, number][] = [];
        for (let at = 0; at + 1 < values.length; at += 2) list.push([values[at]!, values[at + 1]!]);
        local = list.flatMap(([x, y]) => corners(x - half, y - half, x + half, y + half));
        break;
      }
      case 'path':
        local = pathPoints(a['d'] ?? '').flatMap(([x, y]) => corners(x - half, y - half, x + half, y + half));
        break;
      default:
        return null;
    }
    return boxOf(local, look.matrix);
  };

  const text = (element: DrawingElement, look: Look): void => {
    let penX = percentOf(element.attrs['x'], viewWidth);
    let penY = percentOf(element.attrs['y'], viewHeight);
    interface Open {
      startX: number;
      y: number;
      look: Look;
      element: DrawingElement;
      runs: string[];
      size: number;
      ascent: number;
      descent: number;
      guessed: boolean;
    }
    let line: Open | null = null;
    const finish = (): void => {
      if (line === null) return;
      const done = line;
      line = null;
      const words = done.runs.join('');
      if (words.trim() === '') return;
      const width = penX - done.startX;
      const shift = done.look.anchor === 'middle' ? width / 2 : done.look.anchor === 'end' ? width : 0;
      const left = done.startX - shift;
      const box = boxOf(corners(left, done.y - done.ascent, left + width, done.y + done.descent), done.look.matrix);
      const anchor = boxOf([[done.startX, done.y - (done.ascent - done.descent) / 2]], done.look.matrix);
      if (box === null || anchor === null) return;
      const m = done.look.matrix;
      lines.push({
        element: done.element, text: words, box, anchorX: anchor.left, middleY: anchor.top, look: done.look, under: painted.length,
        scale: Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2])), guessed: done.guessed,
      });
    };
    const extents = (size: number, baseline: string): readonly [number, number] => {
      if (baseline === 'middle' || baseline === 'central') return [size * 0.55, size * 0.45];
      if (baseline === 'hanging') return [size * 0.05, size * 0.95];
      return [size * 0.8, size * 0.25];
    };
    const walk = (node: DrawingElement, nodeLook: Look, isText: boolean): void => {
      const a = node.attrs;
      if (isText || a['x'] !== undefined || a['y'] !== undefined) {
        finish();
        if (!isText) {
          if (a['x'] !== undefined) penX = percentOf(a['x'], viewWidth);
          if (a['y'] !== undefined) penY = percentOf(a['y'], viewHeight);
        }
      }
      if (a['dx'] !== undefined) penX += Number(a['dx']);
      if (a['dy'] !== undefined) penY += Number(a['dy']);
      for (const child of node.children) {
        if ('text' in child) {
          const { width, known } = measureText(child.text, nodeLook.size, nodeLook.weight, nodeLook.family, nodeLook.spacing);
          widths.set(child, width);
          if (!known) guessed.add(child);
          if (line === null) {
            const [ascent, descent] = extents(nodeLook.size, nodeLook.baseline);
            line = { startX: penX, y: penY, look: nodeLook, element: node, runs: [], size: nodeLook.size, ascent, descent, guessed: false };
          }
          const open = line as Open;
          open.runs.push(child.text);
          if (!known) open.guessed = true;
          if (nodeLook.size > open.size) {
            const [ascent, descent] = extents(nodeLook.size, nodeLook.baseline);
            open.size = nodeLook.size;
            open.ascent = Math.max(open.ascent, ascent);
            open.descent = Math.max(open.descent, descent);
          }
          penX += width;
        } else {
          walk(child, lookOf(child.attrs, nodeLook), false);
        }
      }
    };
    walk(element, look, true);
    finish();
  };

  /** A stroked shape's segments in the view, to judge a thick stroke over
   * words: a line, a path's points, a polyline/polygon's edges, or a closed
   * shape's outline. */
  const segmentsFor = (element: DrawingElement, look: Look): readonly (readonly [number, number, number, number])[] | undefined => {
    const a = element.attrs;
    const n = (key: string, of: number): number => percentOf(a[key], of);
    const points: [number, number][] = [];
    let closed = false;
    switch (element.name) {
      case 'line':
        points.push([n('x1', viewWidth), n('y1', viewHeight)], [n('x2', viewWidth), n('y2', viewHeight)]);
        break;
      case 'rect': {
        const x = n('x', viewWidth);
        const y = n('y', viewHeight);
        const w = n('width', viewWidth);
        const h = n('height', viewHeight);
        points.push([x, y], [x + w, y], [x + w, y + h], [x, y + h]);
        closed = true;
        break;
      }
      case 'polyline':
      case 'polygon': {
        const values = (a['points'] ?? '').split(' ').map(Number);
        for (let at = 0; at + 1 < values.length; at += 2) points.push([values[at]!, values[at + 1]!]);
        closed = element.name === 'polygon';
        break;
      }
      case 'path': {
        for (const [x, y] of pathPoints(a['d'] ?? '')) points.push([x, y]);
        if (/[Zz]/u.test(a['d'] ?? '') && points.length > 2) {
          const [fx, fy] = points[0]!;
          const [lx, ly] = points.at(-1)!;
          if (fx !== lx || fy !== ly) points.push([fx, fy]);
        }
        break;
      }
      case 'circle': {
        const cx = n('cx', viewWidth);
        const cy = n('cy', viewHeight);
        const r = n('r', viewWidth);
        for (let step = 0; step < 32; step += 1) {
          const angle = (step / 32) * Math.PI * 2;
          points.push([cx + r * Math.cos(angle), cy + r * Math.sin(angle)]);
        }
        closed = true;
        break;
      }
      case 'ellipse': {
        const cx = n('cx', viewWidth);
        const cy = n('cy', viewHeight);
        const rx = n('rx', viewWidth);
        const ry = n('ry', viewHeight);
        for (let step = 0; step < 32; step += 1) {
          const angle = (step / 32) * Math.PI * 2;
          points.push([cx + rx * Math.cos(angle), cy + ry * Math.sin(angle)]);
        }
        closed = true;
        break;
      }
      default:
        return undefined;
    }
    if (points.length < 2) return undefined;
    const [m0, m1, m2, m3, m4, m5] = look.matrix;
    const mapped = points.map(([x, y]): [number, number] => [m0 * x + m2 * y + m4, m1 * x + m3 * y + m5]);
    const segments: [number, number, number, number][] = [];
    const add = (p: readonly [number, number], q: readonly [number, number]): void => {
      segments.push([p[0], p[1], q[0], q[1]]);
    };
    for (let at = 0; at + 1 < mapped.length; at += 1) add(mapped[at]!, mapped[at + 1]!);
    if (closed && mapped.length > 2) add(mapped.at(-1)!, mapped[0]!);
    return segments;
  };

  const visit = (nodes: readonly DrawingNode[], parent: Look): void => {
    for (const node of nodes) {
      if ('text' in node) continue;
      const look = lookOf(node.attrs, parent);
      if (node.name === 'g') {
        visit(node.children, look);
      } else if (node.name === 'text') {
        text(node, look);
      } else {
        const box = shapeBox(node, look);
        if (box !== null) {
          const strokePaints = look.stroke !== 'none' && look.strokeWidth > 0 && look.opacity * look.strokeOpacity > 0;
          const segments = strokePaints ? segmentsFor(node, look) : undefined;
          painted.push({ element: node, box, look, ...(segments === undefined ? {} : { segments }) });
        }
      }
    }
  };
  visit(drawing.children, rootLook(drawing));
  return { painted, lines, widths, guessed };
}

// ---------------------------------------------------------------------------
// What GC can tell of how it looks.
// ---------------------------------------------------------------------------

function colourOf(paint: string, theme: DrawingTheme): string | null {
  if (paint === 'none') return null;
  return DRAWING_PALETTE[paint]?.[theme] ?? paint;
}

function luminance(hex: string): number {
  const channel = (at: number): number => {
    const value = Number.parseInt(hex.slice(at, at + 2), 16) / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

export function contrastRatio(a: string, b: string): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (light + 0.05) / (dark + 0.05);
}

function contains(box: Box, x: number, y: number): boolean {
  return x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;
}

function overlaps(a: Box, b: Box): boolean {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

function area(box: Box): number {
  return (box.right - box.left) * (box.bottom - box.top);
}

function quoted(text: string): string {
  const shown = text.length > 40 ? `${text.slice(0, 39)}…` : text;
  return `“${shown}”`;
}

/** True when a line's glyphs paint anything: its fill or a visible stroke. */
function paintedInk(look: Look): string | null {
  if (look.fill !== 'none' && look.opacity * look.fillOpacity > 0) return look.fill;
  if (look.stroke !== 'none' && look.strokeWidth > 0 && look.opacity * look.strokeOpacity > 0) return look.stroke;
  return null;
}

function linePaints(look: Look): boolean {
  return paintedInk(look) !== null;
}

/** Why a line paints nothing, as the refusal says it. */
function invisibleWhy(look: Look): string {
  if (look.opacity === 0) return 'its opacity is 0';
  if (look.fill === 'none' && look.stroke === 'none') return 'its fill is none and it has no stroke';
  if (look.fill === 'none') return 'it has no fill and its stroke does not show';
  return 'its fill does not show';
}

/** True when two convex polygons overlap (separating axis test). */
function convexPolygonsMeet(a: readonly (readonly [number, number])[], b: readonly (readonly [number, number])[]): boolean {
  for (const polygon of [a, b]) {
    for (let at = 0; at < polygon.length; at += 1) {
      const p = polygon[at]!;
      const q = polygon[(at + 1) % polygon.length]!;
      const ax = -(q[1] - p[1]);
      const ay = q[0] - p[0];
      if (ax === 0 && ay === 0) continue;
      let aMin = Infinity;
      let aMax = -Infinity;
      let bMin = Infinity;
      let bMax = -Infinity;
      for (const [x, y] of a) {
        const value = x * ax + y * ay;
        if (value < aMin) aMin = value;
        if (value > aMax) aMax = value;
      }
      for (const [x, y] of b) {
        const value = x * ax + y * ay;
        if (value < bMin) bMin = value;
        if (value > bMax) bMax = value;
      }
      if (aMax <= bMin || bMax <= aMin) return false;
    }
  }
  return true;
}

/** True when a stroke of half-width `half` along (x1, y1)-(x2, y2), with
 * the cap style named, meets the box. Butt caps end at the endpoints;
 * square and round caps extend along the segment's direction. */
function strokeMeetsBox(x1: number, y1: number, x2: number, y2: number, half: number, cap: string, box: Box): boolean {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const length = Math.hypot(dx, dy);
  if (length === 0) {
    // A zero-length line draws nothing with a butt cap; with round or
    // square caps it is a dot of radius half-width that can hide words.
    if (cap === 'butt') return false;
    if (cap === 'round') {
      const gapX = Math.max(box.left - x1, 0, x1 - box.right);
      const gapY = Math.max(box.top - y1, 0, y1 - box.bottom);
      return gapX * gapX + gapY * gapY <= half * half;
    }
    return x1 + half > box.left && x1 - half < box.right && y1 + half > box.top && y1 - half < box.bottom;
  }
  const ux = dx / length;
  const uy = dy / length;
  const extend = cap === 'butt' ? 0 : half;
  const sx1 = x1 - ux * extend;
  const sy1 = y1 - uy * extend;
  const sx2 = x2 + ux * extend;
  const sy2 = y2 + uy * extend;
  const nx = -uy * half;
  const ny = ux * half;
  const stroke: readonly (readonly [number, number])[] = [
    [sx1 + nx, sy1 + ny], [sx2 + nx, sy2 + ny], [sx2 - nx, sy2 - ny], [sx1 - nx, sy1 - ny],
  ];
  const rect: readonly (readonly [number, number])[] = [
    [box.left, box.top], [box.right, box.top], [box.right, box.bottom], [box.left, box.bottom],
  ];
  return convexPolygonsMeet(stroke, rect);
}

/** The opaque shape painted after a line that hides it, when there is one. */
function coverOf(line: Line, painted: readonly Painted[]): Painted | undefined {
  const band = (line.look.size * line.scale) / 4;
  return painted.slice(line.under).find((shape) => {
    const isLine = shape.element.name === 'line';
    const fillCovers = !isLine && shape.look.fill !== 'none' && shape.look.opacity * shape.look.fillOpacity >= 0.9;
    if (fillCovers) {
      return [line.middleY - band, line.middleY, line.middleY + band].some((y) => {
        const span = fillSpan(shape, y);
        return span !== null && Math.min(span[1], line.box.right) - Math.max(span[0], line.box.left) > 1;
      });
    }
    // A shape without an opaque fill can still hide words under a thick
    // visible stroke: a line, path, polyline, polygon or stroked outline.
    if (shape.look.stroke === 'none' || shape.look.strokeWidth <= 0 || shape.look.opacity * shape.look.strokeOpacity < 0.9 ||
      shape.segments === undefined) return false;
    const [a, b, c, d] = shape.look.matrix;
    const width = shape.look.strokeWidth * Math.sqrt(Math.abs(a * d - b * c));
    // A thin connector crossing words does not hide them; a thick stroke
    // that covers a real part of the type does.
    if (width < line.look.size * line.scale * 0.5) return false;
    return shape.segments.some(([x1, y1, x2, y2]) => strokeMeetsBox(x1, y1, x2, y2, width / 2, shape.look.linecap, line.box));
  });
}

/** Where a shape's fill lies on the row at `y`, left to right: none for a
 * line (it is only ever a stroke), the chord of a circle or an ellipse (they
 * are round, not their box), the box for anything else. */
function fillSpan(shape: Painted, y: number): readonly [number, number] | null {
  if (shape.element.name === 'line') return null;
  const { left, right, top, bottom } = shape.box;
  if (y < top || y > bottom) return null;
  if (shape.element.name === 'circle' || shape.element.name === 'ellipse') {
    const rx = (right - left) / 2;
    const ry = (bottom - top) / 2;
    const k = ry <= 0 ? 0 : 1 - ((y - (top + bottom) / 2) / ry) ** 2;
    if (k <= 0) return null;
    const half = rx * Math.sqrt(k);
    return [(left + right) / 2 - half, (left + right) / 2 + half];
  }
  return [left, right];
}

function round(value: number): string {
  return String(Math.round(value));
}

function look(drawing: Drawing, layout: Layout, lineOf: (element: DrawingElement) => number | undefined, problems: Problems, hints: Problems): void {
  const [vx, vy, vw, vh] = drawing.viewBox;
  const view: Box = { left: vx, top: vy, right: vx + vw, bottom: vy + vh };
  const where = (element: DrawingElement, words?: string): string => {
    const line = lineOf(element);
    return `${line === undefined ? '' : `line ${line} `}<${element.name}>${words === undefined ? '' : ` ${quoted(words)}`}`;
  };
  const columnScale = Math.min(1, DRAWING_SHOWN_WIDTH / vw);
  const largeScale = Math.min(1, DRAWING_LARGE_WIDTH / vw);

  for (const shape of layout.painted) {
    // A border's outer half may lie past the edge: a divider drawn edge to
    // edge, a frame around the whole view. Only the shape itself counts.
    const [a, b, c, d] = shape.look.matrix;
    const slack = 1 + (shape.look.stroke === 'none' ? 0 : (shape.look.strokeWidth / 2) * Math.sqrt(Math.abs(a * d - b * c)));
    if (!overlaps(shape.box, view)) {
      problems.add(where(shape.element), `lies wholly outside the view (${drawing.viewBox.join(' ')}), so it would not show`);
    } else if ((shape.box.left < view.left - slack || shape.box.top < view.top - slack || shape.box.right > view.right + slack || shape.box.bottom > view.bottom + slack) &&
      !(shape.box.left <= view.left && shape.box.top <= view.top && shape.box.right >= view.right && shape.box.bottom >= view.bottom)) {
      hints.add(where(shape.element), 'runs past the edge of the view and is cut off there');
    }
  }

  // Type that reads only in the large view is one hint for the drawing:
  // it has one cause, the drawing's width.
  const smallBeside: { readonly at: string; readonly size: number; readonly need: number }[] = [];
  for (const line of layout.lines) {
    const at = where(line.element, line.text);
    // Words nobody can see are refused by name, so a screen reader never
    // hears what the owner cannot see.
    if (!linePaints(line.look)) {
      problems.add(at, `is invisible: ${invisibleWhy(line.look)}, so nobody can see these words: leave them out, or paint them`);
      continue;
    }
    // What rests on a width GC only guessed is never refused: said as a
    // hint, with the guess, for her to check in the picture.
    const fault = (detail: string): void => {
      if (line.guessed) hints.add(at, `may be wrong here: ${detail} (GC cannot measure these letters, so this rests on its guess; look at the picture before you change it)`);
      else problems.add(at, detail);
    };
    if (!overlaps(line.box, view)) {
      fault(`lies wholly outside the view (${drawing.viewBox.join(' ')}), so it would not show`);
      continue;
    }
    if (line.box.left < view.left - 0.5 || line.box.right > view.right + 0.5) {
      fault(`runs out of the view: it is ${round(line.box.right - line.box.left)} wide from ${round(line.box.left)}, and the view ends at ${round(view.left)} and ${round(view.right)}`);
    }
    // Its box: the smallest shape painted before it that holds its anchor.
    let holder: Painted | null = null;
    for (const shape of layout.painted.slice(0, line.under)) {
      if (shape.element.name !== 'rect' || (shape.look.fill === 'none' && shape.look.stroke === 'none')) continue;
      if (!contains(shape.box, line.anchorX, line.middleY)) continue;
      if (holder === null || area(shape.box) <= area(holder.box)) holder = shape;
    }
    if (holder !== null && !(holder.box.left <= view.left && holder.box.right >= view.right)) {
      const over = Math.max(holder.box.left - line.box.left, line.box.right - holder.box.right);
      const room = Math.min(line.box.left - holder.box.left, holder.box.right - line.box.right);
      if (over > 0.5) {
        fault(`is ${round(line.box.right - line.box.left)} wide but its box (${where(holder.element)}) is ${round(holder.box.right - holder.box.left)}: shorten the words, make the type smaller or the box wider`);
      } else if (room < 4 && !line.guessed) {
        hints.add(at, `has less than 4 units of room inside its box (${where(holder.element)}): it reads cramped`);
      }
    }
    // Words a filled shape drawn after them covers: the shape hides them.
    const cover = coverOf(line, layout.painted);
    if (cover !== undefined) {
      fault(`is partly under ${where(cover.element)}, which is drawn after it and hides it: move the words or the shape, or shorten the words`);
    }
    const size = line.look.size * line.scale;
    if (size * largeScale < DRAWING_SMALLEST_TYPE) {
      problems.add(at, `is ${round(size * largeScale)} px even at full size: make it at least ${Math.ceil(DRAWING_SMALLEST_TYPE / largeScale / line.scale)}`);
    } else if (size * columnScale < DRAWING_SMALLEST_TYPE) {
      smallBeside.push({ at, size, need: Math.ceil(DRAWING_SMALLEST_TYPE / columnScale / line.scale) });
    }
    const inkPaint = paintedInk(line.look) ?? line.look.fill;
    for (const theme of DRAWING_THEMES) {
      const ink = colourOf(inkPaint, theme);
      if (ink === null) continue;
      let ground = colourOf(BACKDROP, theme)!;
      for (const shape of layout.painted.slice(0, line.under)) {
        const fill = colourOf(shape.look.fill, theme);
        if (fill === null || shape.look.opacity * shape.look.fillOpacity < 0.9) continue;
        const span = fillSpan(shape, line.middleY);
        if (span !== null && line.anchorX >= span[0] && line.anchorX <= span[1]) ground = fill;
      }
      const ratio = contrastRatio(ink, ground);
      const large = line.look.size >= 18 || (line.look.weight === 'bold' && line.look.size >= 14);
      const said = `${inkPaint} on ${ground === colourOf(BACKDROP, theme) ? 'the page' : ground} reads ${ratio.toFixed(1)}:1 in the ${theme} theme`;
      if (ratio < 3) problems.add(at, `${said}: use on-colour on yellow, green, blue, coral and purple, ink on paper, card and soft, and colour names throughout (or hex throughout)`);
      else if (ratio < 4.5 && !large) hints.add(at, `${said}, which is faint for type this small`);
    }
  }
  if (smallBeside.length > 0) {
    // Said as something to do: the size that reads, or the width at which
    // what she wrote reads. Small models act on a number, not on a reason.
    const smallest = Math.min(...smallBeside.map((line) => line.size));
    const one = smallBeside.length === 1;
    const [lines, them] = one ? ['is a line', 'it'] : [`are ${smallBeside.length} lines`, 'them'];
    hints.add(smallBeside[0]!.at, `here ${lines} under ${DRAWING_SMALLEST_TYPE} px where the plan shows ${them} (${one ? '' : 'down to '}${Math.floor(smallest * columnScale * 10) / 10} px): ` +
      `the drawing is ${round(vw)} wide and shown ${DRAWING_SHOWN_WIDTH}, so every size shrinks to ${Math.floor(columnScale * 100)} %. ` +
      `Make ${them} at least ${Math.max(...smallBeside.map((line) => line.need))}, or draw the part that matters at most ${Math.floor(DRAWING_SHOWN_WIDTH * smallest / DRAWING_SMALLEST_TYPE)} wide. ` +
      `Leave ${them} only if ${one ? 'it' : 'they'} need not read until the owner opens the picture larger`);
  }
}

/** The drawing's words in reading order: lines that overlap in height are
 * one row, read left to right; rows top to bottom. */
function readingOrder(drawing: Drawing, layout: Layout): readonly string[] {
  const [vx, vy, vw, vh] = drawing.viewBox;
  const view: Box = { left: vx, top: vy, right: vx + vw, bottom: vy + vh };
  // What nobody can see (invisible, or under a shape painted after it) is
  // not read aloud: `reads` is what the owner sees.
  const shown = layout.lines.filter((line) => overlaps(line.box, view) && linePaints(line.look) && coverOf(line, layout.painted) === undefined)
    .sort((a, b) => a.box.top - b.box.top || a.box.left - b.box.left);
  const rows: Line[][] = [];
  for (const line of shown) {
    const row = rows.at(-1);
    const middle = (line.box.top + line.box.bottom) / 2;
    if (row !== undefined && row.some((other) => middle > other.box.top && middle < other.box.bottom)) row.push(line);
    else rows.push([line]);
  }
  const reads: string[] = [];
  let total = 0;
  for (const row of rows) {
    const words = row.sort((a, b) => a.box.left - b.box.left).map((line) => line.text.trim()).join(' · ');
    if (total + words.length > DRAWING_READS_MAX_CHARS) {
      reads.push('…');
      break;
    }
    total += words.length;
    reads.push(words);
  }
  return reads;
}

// ---------------------------------------------------------------------------
// Reading Margo's SVG, and writing GC's.
// ---------------------------------------------------------------------------

/**
 * Read a drawing as Margo sent it. Refuses (`DrawingError`) with every
 * problem found; otherwise the tree GC keeps, its hints and its words in
 * reading order.
 */
export function checkDrawing(source: string): CheckedDrawing {
  const problems = new Problems();
  if (source.length > DRAWING_MAX_CHARS) {
    problems.add('the drawing', `is ${source.length} characters; a drawing holds at most ${DRAWING_MAX_CHARS}`);
    throw new DrawingError(problems.list, problems.count);
  }
  const svg = readSource(source, problems);
  if (svg === null || problems.count > 0) throw new DrawingError(problems.list, problems.count);
  const lines = new Map<DrawingElement, number>();
  let title = '';
  let description = '';
  const build = (element: ReadElement): MutableElement => {
    const built: MutableElement = { name: element.name as DrawingElement['name'], attrs: Object.fromEntries(element.attrs), children: [] };
    for (const child of element.children) {
      if ('text' in child) built.children.push({ text: child.text });
      else built.children.push(build(child));
    }
    lines.set(built as DrawingElement, element.line);
    return built;
  };
  const children: MutableElement[] = [];
  for (const child of svg.children) {
    if ('text' in child) continue;
    const words = child.children.map((part) => ('text' in part ? part.text : '')).join('');
    if (child.name === 'title') title = oneLine(words);
    else if (child.name === 'desc') description = oneLine(words);
    else children.push(build(child));
  }
  if (title === '' || title.length > PICTURE_TITLE_MAX_CHARS) problems.add(`line ${svg.line} <title>`, `must be 1 to ${PICTURE_TITLE_MAX_CHARS} characters: name what is drawn`);
  if (description === '' || description.length > PICTURE_DESCRIPTION_MAX_CHARS) problems.add(`line ${svg.line} <desc>`, `must be 1 to ${PICTURE_DESCRIPTION_MAX_CHARS} characters: say what the screen is for`);
  const settle = (element: MutableElement): void => {
    if (element.name === 'text') settleWords(element);
    else for (const child of element.children) if (!('text' in child)) settle(child);
  };
  for (const child of children) settle(child);
  const viewBox = (svg.attrs.get('viewBox') ?? '0 0 0 0').split(' ').map(Number) as unknown as Drawing['viewBox'];
  const rootAttrs = Object.fromEntries(svg.attrs);
  delete rootAttrs['viewBox'];
  const drawing: Drawing = { format: 1, title, description, viewBox, attrs: rootAttrs, children };
  const hints = new Problems();
  const layout = layOut(drawing);
  look(drawing, layout, (element) => lines.get(element), problems, hints);
  if (problems.count > 0) throw new DrawingError(problems.list, problems.count);
  return { drawing, hints: hints.list, reads: readingOrder(drawing, layout) };
}

/** Thrown when a stored drawing is not one GC would have written. */
export class StoredDrawingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StoredDrawingError';
  }
}

/** A stored drawing read back: every name and value checked again, so what
 * GC writes out is only ever what the reader allows. */
export function readStoredDrawing(value: unknown): Drawing {
  const fail = (why: string): never => {
    throw new StoredDrawingError(`a stored drawing is not one GC writes: ${why}`);
  };
  const isRecord = (candidate: unknown): candidate is Record<string, unknown> => typeof candidate === 'object' && candidate !== null && !Array.isArray(candidate);
  if (!isRecord(value) || value['format'] !== 1) return fail('format');
  const { title, description, viewBox, attrs, children } = value;
  if (typeof title !== 'string' || typeof description !== 'string') return fail('words');
  /** Stored words are checked again: no invisible, control, direction or
   * non-character code point, and (GC writes one line per word run) no
   * line break or tab. */
  const wordsBad = (text: string): boolean => {
    if (invisibleCharacterIn(text) !== null) return true;
    for (const char of text) {
      const code = char.codePointAt(0) ?? 0;
      if (code === 0xfffe || code === 0xffff || (code >= 0xd800 && code <= 0xdfff)) return true;
      if (isRefusedReasonCharacter(code) || code === 0x09 || code === 0x0a || code === 0x0d) return true;
    }
    return false;
  };
  if (wordsBad(title) || wordsBad(description)) return fail('words');
  const storedTitle = oneLine(title);
  const storedDescription = oneLine(description);
  if (storedTitle === '' || storedTitle.length > PICTURE_TITLE_MAX_CHARS) return fail('title');
  if (storedDescription === '' || storedDescription.length > PICTURE_DESCRIPTION_MAX_CHARS) return fail('description');
  if (!Array.isArray(viewBox) || viewBox.length !== 4 || viewBox.some((side) => typeof side !== 'number' || !Number.isFinite(side))) return fail('viewBox');
  let count = 0;
  const attributes = (raw: unknown, element: string, isRoot: boolean): Record<string, string> => {
    if (!isRecord(raw)) return fail(`attributes of <${element}>`);
    const out: Record<string, string> = {};
    for (const [name, written] of Object.entries(raw)) {
      if (typeof written !== 'string') return fail(`${name} on <${element}>`);
      const read = isRoot && name !== 'opacity' && !INHERITED.has(name) ? { no: 'root' } : readAttribute(element, name, written, false);
      if ('no' in read || read.ok !== written) return fail(`${name} on <${element}>`);
      out[name] = written;
    }
    return out;
  };
  const nodes = (raw: unknown, parent: string, depth: number): DrawingNode[] => {
    if (!Array.isArray(raw) || depth > DRAWING_MAX_DEPTH) return fail('children');
    return raw.map((node): DrawingNode => {
      if (!isRecord(node)) return fail('a node');
      if ('text' in node) {
        count += 1;
        if (count > DRAWING_MAX_ELEMENTS) return fail('a run of words');
        if (typeof node['text'] !== 'string' || (parent !== 'text' && parent !== 'tspan') || Object.keys(node).length !== 1) return fail('words');
        if (node['text'] === '' || wordsBad(node['text'])) return fail('words');
        return { text: node['text'] };
      }
      const name = node['name'];
      count += 1;
      if (typeof name !== 'string' || count > DRAWING_MAX_ELEMENTS) return fail('an element');
      const refusedHere = refusal(name, { name: parent, line: 0, attrs: new Map(), children: [], refused: false }, depth);
      if (refusedHere !== null || name === 'title' || name === 'desc') return fail(`<${name}> in <${parent}>`);
      return { name: name as DrawingElement['name'], attrs: attributes(node['attrs'], name, false), children: nodes(node['children'], name, depth + 1) };
    });
  };
  return {
    format: 1,
    title: storedTitle,
    description: storedDescription,
    viewBox: viewBox as unknown as Drawing['viewBox'],
    attrs: attributes(attrs, 'svg', true),
    children: nodes(children, 'svg', 1),
  };
}

function escapeText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeAttribute(value: string): string {
  return escapeText(value).replace(/"/g, '&quot;');
}

/** The value GC writes for one attribute in a theme. */
function writtenValue(name: string, value: string, theme: DrawingTheme): string {
  if (name === 'fill' || name === 'stroke') return colourOf(value, theme) ?? 'none';
  if (name === 'font-family') return DRAWING_FONT_STACKS[value as DrawingFontFamily];
  return value;
}

/**
 * The SVG GC writes for a drawing in a theme: only the elements and
 * attributes the reader allows (checked again here), every value written
 * from what was understood, colour names as the theme's colours, and each
 * run of words its measured width (`textLength`), so it fills exactly the
 * room GC worked out on any computer (a run in letters GC cannot measure
 * has none: it is drawn as the browser draws it).
 */
export function drawingSvg(drawing: Drawing, theme: DrawingTheme): string {
  const layout = layOut(drawing);
  const [x, y, width, height] = drawing.viewBox;
  const attrs = (record: Readonly<Record<string, string>>): string => Object.entries(record).map(([name, value]) => {
    if (!Object.hasOwn(ATTRIBUTES, name)) throw new StoredDrawingError(`GC will not write the attribute ${name}`);
    return ` ${name}="${escapeAttribute(writtenValue(name, value, theme))}"`;
  }).join('');
  const write = (node: DrawingNode): string => {
    if ('text' in node) {
      // A run GC only guessed is drawn as it is: never stretched to a guess.
      if (layout.guessed.has(node)) return `<tspan>${escapeText(node.text)}</tspan>`;
      const measured = layout.widths.get(node) ?? 0;
      return `<tspan textLength="${writeNumber(measured)}" lengthAdjust="spacingAndGlyphs">${escapeText(node.text)}</tspan>`;
    }
    const name: string = node.name;
    if (!(DRAWING_ELEMENTS as readonly string[]).includes(name) || name === 'svg' || name === 'title' || name === 'desc') {
      throw new StoredDrawingError(`GC will not write the element ${name}`);
    }
    const inside = node.children.map(write).join('');
    return inside === '' ? `<${node.name}${attrs(node.attrs)}/>` : `<${node.name}${attrs(node.attrs)}>${inside}</${node.name}>`;
  };
  const root = { 'font-family': 'body', fill: 'ink', ...drawing.attrs };
  return `<svg xmlns="${SVG_NS}" viewBox="${[x, y, width, height].map(writeNumber).join(' ')}" width="${writeNumber(width)}" height="${writeNumber(height)}"${attrs(root)}>` +
    `<title>${escapeText(drawing.title)}</title><desc>${escapeText(drawing.description)}</desc>${drawing.children.map(write).join('')}</svg>`;
}

/** The drawing's words in reading order, worked out again from a stored
 * drawing. */
export function drawingReads(drawing: Drawing): readonly string[] {
  return readingOrder(drawing, layOut(drawing));
}
