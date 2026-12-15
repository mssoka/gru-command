/**
 * The question deck and the Plan room never fade a yellow (#693; owner
 * ruling: butter yellow, no muddy brown). Margo's pick, "Lock it in" in the
 * dark theme, the "Margo recommends" line and her live bubble are yellow;
 * seen through any transparency they read as mustard or khaki. So both move
 * by transform only: no keyframes and no transition touch opacity, filter
 * or a background, and only the deck's stacked card edges and number badges
 * are drawn below full opacity, none of them yellow. Under reduced motion
 * nothing in the deck moves at all.
 *
 * This suite reads the real CSS; the browser e2e (web/e2e/plan-room.spec.ts,
 * "dark theme: no deck control fades…") watches the deck live.
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

function read(file: string): string {
  return readFileSync(new URL(file, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//gu, '');
}

const DECK = read('./plan-deck.css');
const ROOM = read('./plan-room.css');

/** Rules allowed below full opacity: none of them is a yellow surface. */
const DECK_SEE_THROUGH = new Set([
  '.plan-deck__stage--stacked::before',
  '.plan-deck__stage--stacked::after',
  '.plan-deck__key',
  '.plan-deck__tile--on .plan-deck__key',
]);

interface Rule {
  /** The @media prelude the rule sits in, or '' at the top level. */
  readonly media: string;
  readonly selectors: readonly string[];
  readonly body: string;
}

/** The style rules, each with the @media it sits in; @keyframes are left out. */
function rules(css: string): readonly Rule[] {
  const found: Rule[] = [];
  const walk = (text: string, media: string): void => {
    let at = 0;
    for (let open = text.indexOf('{', at); open !== -1; open = text.indexOf('{', at)) {
      let depth = 1;
      let end = open + 1;
      for (; depth > 0 && end < text.length; end += 1) {
        if (text[end] === '{') depth += 1;
        if (text[end] === '}') depth -= 1;
      }
      const prelude = text.slice(at, open).trim();
      const body = text.slice(open + 1, end - 1);
      if (prelude.startsWith('@media')) walk(body, prelude);
      else if (!prelude.startsWith('@')) found.push({ media, selectors: prelude.split(',').map((entry) => entry.trim()), body });
      at = end;
    }
  };
  walk(css, '');
  return found;
}

function keyframes(css: string): readonly { readonly name: string; readonly body: string }[] {
  const found: { name: string; body: string }[] = [];
  const start = /@keyframes\s+([\w-]+)\s*\{/gu;
  for (let match = start.exec(css); match !== null; match = start.exec(css)) {
    let depth = 1;
    let at = start.lastIndex;
    while (depth > 0 && at < css.length) {
      if (css[at] === '{') depth += 1;
      if (css[at] === '}') depth -= 1;
      at += 1;
    }
    found.push({ name: match[1]!, body: css.slice(start.lastIndex, at - 1) });
  }
  return found;
}

/** Every rule drawn below full opacity that is not allowed to be. */
function seeThrough(css: string, allowed: ReadonlySet<string>): readonly string[] {
  const found: string[] = [];
  for (const rule of rules(css)) {
    const opacity = /(^|[\s;])opacity\s*:\s*([\d.]+)/u.exec(rule.body);
    if (opacity === null || Number(opacity[2]) >= 1) continue;
    for (const selector of rule.selectors) if (!allowed.has(selector)) found.push(`${selector} is drawn at opacity ${opacity[2]}`);
  }
  return found;
}

/** The classes an element matched by this compound selector carries; a
 * BEM modifier (`a__b--c`) is always worn with its base (`a__b`). */
function classesOf(compound: string): readonly string[] {
  return [...compound.matchAll(/\.([\w-]+)/gu)].flatMap((match) => {
    const name = match[1]!;
    const base = name.split('--')[0]!;
    return base === name ? [name] : [name, base];
  });
}

/** Animated or transitioned selectors the reduced-motion block leaves moving. */
function movingUnderReduce(css: string): { readonly moving: readonly string[]; readonly loose: readonly string[] } {
  const all = rules(css);
  const reduce = all.filter((rule) => /prefers-reduced-motion\s*:\s*reduce/u.test(rule.media));
  const stills = new Set(reduce
    .filter((rule) => /animation\s*:\s*none\s*!important/u.test(rule.body) && /transition\s*:\s*none\s*!important/u.test(rule.body))
    .flatMap((rule) => rule.selectors));
  const hidden = new Set(reduce.filter((rule) => /display\s*:\s*none/u.test(rule.body)).flatMap((rule) => rule.selectors));
  // A rule inside any prefers-reduced-motion query is gated already.
  const moving = all
    .filter((rule) => !/prefers-reduced-motion/u.test(rule.media))
    .filter((rule) => /(^|[\s;])(animation(-name)?|transition(-property)?)\s*:\s*(?!none)/u.test(rule.body))
    .flatMap((rule) => rule.selectors);
  const loose = moving.filter((selector) => {
    const compounds = selector.split(/\s*[>+~]\s*|\s+/u).filter((entry) => entry !== '');
    const subject = compounds.at(-1) ?? '';
    const pseudo = /::[\w-]+/u.exec(subject)?.[0] ?? '';
    const stilled = classesOf(subject).some((name) => stills.has(`.${name}${pseudo}`));
    const gone = compounds.some((compound) => classesOf(compound).some((name) => hidden.has(`.${name}`)));
    return !stilled && !gone;
  });
  return { moving, loose };
}

describe('the question deck and the Plan room move without fading (#693)', () => {
  it('have no keyframes that change opacity or filter', () => {
    expect(keyframes(DECK).map((frame) => frame.name)).toEqual(expect.arrayContaining(['plan-deck-card-in', 'plan-deck-stamp', 'plan-deck-fly']));
    expect(keyframes(ROOM).map((frame) => frame.name)).toEqual(['plan-pulse']);
    for (const frame of [...keyframes(DECK), ...keyframes(ROOM)]) expect(frame.body, `@keyframes ${frame.name}`).not.toMatch(/opacity|filter/u);
  });

  it('transition transform and shadow only, never opacity, filter, a background or all', () => {
    const transitions = [...`${DECK}\n${ROOM}`.matchAll(/transition\s*:\s*([^;]+);/gu)].map((match) => match[1]!.trim());
    expect(transitions.length).toBeGreaterThan(0);
    for (const value of transitions) {
      if (value.startsWith('none')) continue;
      expect(value).not.toMatch(/opacity|filter|background|\ball\b/u);
    }
  });

  it('draw nothing below full opacity but the deck\'s card edges and number badges, and filter nothing', () => {
    expect(DECK).not.toMatch(/(^|[\s;{])filter\s*:/u);
    expect(ROOM).not.toMatch(/(^|[\s;{])filter\s*:/u);
    expect(seeThrough(DECK, DECK_SEE_THROUGH)).toEqual([]);
    // The room has no see-through rule at all: her live bubble is yellow.
    expect(seeThrough(ROOM, new Set())).toEqual([]);
  });

  it('stop every animation and transition when the system asks for reduced motion', () => {
    const deck = movingUnderReduce(DECK);
    // The card, its thud, the tiles, buttons, stamp, box, end-screen rows,
    // dots and confetti all move when motion is on.
    expect(deck.moving.length).toBeGreaterThanOrEqual(10);
    expect(deck.loose).toEqual([]);
    // The room's one animation, her working dot, runs only when motion is on.
    expect(movingUnderReduce(ROOM)).toEqual({ moving: [], loose: [] });
  });
});
