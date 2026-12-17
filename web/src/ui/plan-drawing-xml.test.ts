// @vitest-environment happy-dom

import { describe, expect, it } from 'vitest';
import { checkDrawing, DRAWING_THEMES, drawingSvg, DrawingError, readStoredDrawing } from '../../../src/plans/drawing.js';

/**
 * The reader and writer together, seeded (review locks2 M4): every drawing
 * GC accepts is written in both themes and parsed by a real XML parser, so
 * what GC serves is always well-formed SVG. Words include entities,
 * noncharacters, control and text-direction characters and comment tricks;
 * attributes include lookalike names, numbers at the edges and references.
 */

const SEEDS = [693, 7, 2026, 11, 12] as const;
const WORDS = [
  'Add item', 'a&amp;b', '&lt;script&gt;', '&#x3c;b&#x3e;', ']]&gt;', '"quoted"', "it's", 'Добавить', 'إضافة', '添加', '👍🏽',
  '&#xFFFE;', '\uFFFF', '&#x85;', '\u2028', '&#x202E;evil', '\u00ad', 'x\u0301', '&#1114111;', '&#xD800;', '&#0;', '\t', '\r\n',
  '  spaced  ', '&quot;&apos;', '&#X41;', '&amp;#x3c;', '-->', '<!--c-->', '?>', '\u0000', '\u001b[31m', 'A'.repeat(30),
] as const;
const NUMS = ['0', '10', '-5', '1e2', '1E-3', '+.5', '5.', '.5e+1', '1e6', '1000001', 'NaN', 'Infinity', '0x10', '1e400', '-0', '5px', ' 7 ', '50%', '-5%', '1,2', '٣', '１', '0000000001', '1e-400'] as const;
const PAINTS = ['ink', 'yellow', 'on-colour', '#fff', '#ABCDEF', 'none', 'url(#a)', 'red', 'currentColor', ' card ', '#12345', 'constructor', '__proto__', 'toString', 'INK', 'javascript:alert(1)'] as const;
const ATTRS: Readonly<Record<string, readonly string[]>> = {
  x: NUMS, y: NUMS, dx: NUMS, dy: NUMS, width: NUMS, height: NUMS, rx: NUMS, ry: NUMS, r: NUMS, cx: NUMS, cy: NUMS, x1: NUMS, y1: NUMS, x2: NUMS, y2: NUMS,
  points: ['0 0 10 10', '0,0,10,10,20', '1e2 1e2 50 50', '0 0 nan 1'], d: ['M0 0 L10 10', 'M0 0 L1e400 1', 'M 0 0 A 5 5 0 0 1 10 10 Z', 'L0 0', 'M0 0 url(x)', 'M0 0 h10 v10 z m1 1'],
  transform: ['translate(10)', 'rotate(45 10 10)', 'scale(2,3)', 'matrix(1 0 0 1 0 0)', 'skewX(10)', 'translate(1) expression(x)', 'rotate(1e6)', 'scale(0)'],
  fill: PAINTS, stroke: PAINTS, 'stroke-width': NUMS, 'stroke-dasharray': ['none', '1 2', '-1', '0.0001'], opacity: ['0', '0.5', '1', '2'], 'font-size': NUMS,
  'font-weight': ['bold', '700', '450', 'bolder'], 'font-family': ['body', 'mono', 'Comic Sans', 'body;x'], 'text-anchor': ['start', 'middle', 'end', 'MIDDLE'],
  'letter-spacing': NUMS, 'text-decoration': ['underline', 'blink'],
  onload: ['alert(1)'], href: ['javascript:alert(1)'], 'xlink:href': ['#a'], style: ['fill:red'], class: ['a'], id: ['a'], Fill: ['ink'], 'xml:space': ['preserve'],
};
const ELEMENTS = ['g', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'path', 'text', 'tspan', 'script', 'image', 'use', 'foreignObject', 'a', 'style', 'Rect', 'svg:rect', 'animate', 'title'] as const;

function fuzzer(seed: number) {
  let state = seed >>> 0;
  const random = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
  const pick = <T,>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
  const escapeValue = (value: string, quote: string): string => (random() < 0.85 ? value.replaceAll(quote, quote === '"' ? '&quot;' : '&apos;') : value);
  const FORBIDDEN = ['onload', 'href', 'xlink:href', 'style', 'class', 'id', 'Fill', 'xml:space'];
  const VALID_ELEMENTS = ['g', 'rect', 'text', 'circle', 'path', 'line', 'polygon', 'tspan', 'ellipse', 'polyline'] as const;
  const element = (depth: number): string => {
    const name = depth > 0 && random() < 0.3 ? 'tspan' : random() < 0.9 ? pick(VALID_ELEMENTS) : pick(ELEMENTS);
    const names = random() < 0.9 ? Object.keys(ATTRS).filter((name) => !FORBIDDEN.includes(name)) : Object.keys(ATTRS);
    let attrs = '';
    const count = Math.floor(random() * 5);
    for (let index = 0; index < count; index += 1) {
      const attribute = pick(names);
      const quote = random() < 0.8 ? '"' : "'";
      attrs += ` ${attribute}=${quote}${escapeValue(pick(ATTRS[attribute]!), quote)}${quote}`;
    }
    if (name === 'text' || name === 'tspan') {
      let inside = '';
      const runs = 1 + Math.floor(random() * 3);
      for (let index = 0; index < runs; index += 1) inside += random() < 0.3 && depth < 4 ? element(depth + 1) : pick(WORDS);
      return `<${name} x="${10 + Math.floor(random() * 200)}" y="${30 + Math.floor(random() * 700)}" font-size="${12 + Math.floor(random() * 20)}"${attrs}>${inside}</${name}>`;
    }
    if (name === 'g' && depth < 4) {
      let inside = '';
      const runs = Math.floor(random() * 3);
      for (let index = 0; index < runs; index += 1) inside += element(depth + 1);
      return `<g${attrs}>${inside}</g>`;
    }
    return `<${name}${attrs}/>`;
  };
  const mutate = (source: string): string => {
    if (random() < 0.97) return source;
    const chars = ['<', '>', '&', '"', "'", '\u0000', '\uFFFE', '<![CDATA[x]]>', '<!DOCTYPE x>', '<?pi?>', '&ent;', '</g>', ' ', '\u202e', 'é', '&#x41;'];
    const at = Math.floor(random() * source.length);
    return source.slice(0, at) + pick(chars) + source.slice(at);
  };
  return { random, pick, element, mutate };
}

describe('a drawing GC accepts is always well-formed XML', () => {
  it('parses every written drawing in both themes across the seeded fuzz (seeds 693, 7, 2026, 11, 12)', () => {
    expect(new DOMParser().parseFromString('<svg><', 'image/svg+xml').querySelector('parsererror')).not.toBeNull();
    let accepted = 0;
    let parsed = 0;
    for (const seed of SEEDS) {
      const { random, pick, element, mutate } = fuzzer(seed);
      for (let round = 0; round < 600; round += 1) {
        let body = '<rect x="0" y="0" width="390" height="844" fill="paper"/>';
        const count = 1 + Math.floor(random() * 6);
        for (let at = 0; at < count; at += 1) body += element(0);
        const source = mutate(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 390 844"><title>${pick(WORDS)} t</title><desc>${pick(WORDS)} d</desc>${body}</svg>`);
        let checked;
        try {
          checked = checkDrawing(source);
        } catch (error) {
          expect(error, `seed ${seed} round ${round}`).toBeInstanceOf(DrawingError);
          continue;
        }
        accepted += 1;
        const stored = readStoredDrawing(JSON.parse(JSON.stringify(checked.drawing)) as unknown);
        expect(JSON.stringify(stored)).toBe(JSON.stringify(checked.drawing));
        for (const theme of DRAWING_THEMES) {
          const output = drawingSvg(stored, theme);
          const document = new DOMParser().parseFromString(output, 'image/svg+xml');
          const failure = document.querySelector('parsererror');
          expect(failure?.textContent ?? null, `seed ${seed} round ${round} ${theme}\n${source}\n${output}`).toBeNull();
          expect(document.documentElement.localName).toBe('svg');
          parsed += 1;
        }
      }
    }
    expect(accepted).toBeGreaterThan(20);
    expect(parsed).toBe(accepted * DRAWING_THEMES.length);
  });
});
