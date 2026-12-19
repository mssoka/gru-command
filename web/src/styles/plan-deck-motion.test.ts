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
 * "dark theme: no deck control fades…") watches the deck live. Its own
 * parser is tested last: a rule it cannot read would pass unseen.
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

function read(file: string): string {
  return readFileSync(new URL(file, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//gu, '');
}

const DECK = read('./plan-deck.css');
const ROOM = read('./plan-room.css');
const SHARED = read('./components.css');

/** Rules allowed below full opacity: none of them is a yellow surface. */
const DECK_SEE_THROUGH = new Set([
  '.plan-deck__stage--stacked::before',
  '.plan-deck__stage--stacked::after',
  '.plan-deck__key',
  '.plan-deck__tile--on .plan-deck__key',
]);

interface Rule {
  /** The @media preludes the rule sits in, joined, or '' at the top level. */
  readonly media: string;
  /** The @container preludes it sits in, joined, or ''. */
  readonly container: string;
  readonly selectors: readonly string[];
  readonly body: string;
}

/** A selector list split at its own commas, not those inside `:not(a, b)`. */
function selectorList(prelude: string): readonly string[] {
  const found: string[] = [];
  let depth = 0;
  let start = 0;
  for (let at = 0; at < prelude.length; at += 1) {
    if (prelude[at] === '(') depth += 1;
    if (prelude[at] === ')') depth -= 1;
    if (prelude[at] === ',' && depth === 0) {
      found.push(prelude.slice(start, at).trim());
      start = at + 1;
    }
  }
  return [...found, prelude.slice(start).trim()];
}

/** The style rules, each with the @media it sits in. The grouping at-rules
 * (@media, @supports, @container, @layer, @scope) are walked into: a rule
 * in one still applies. @keyframes and the other at-rules are left out. */
function rules(css: string): readonly Rule[] {
  const found: Rule[] = [];
  const join = (outer: string, inner: string): string => (outer === '' ? inner : `${outer} and ${inner}`);
  const walk = (text: string, media: string, container: string): void => {
    let at = 0;
    for (let open = text.indexOf('{', at); open !== -1; open = text.indexOf('{', at)) {
      let depth = 1;
      let end = open + 1;
      for (; depth > 0 && end < text.length; end += 1) {
        if (text[end] === '{') depth += 1;
        if (text[end] === '}') depth -= 1;
      }
      // A statement before the block (`@layer a, b;`) is not its prelude.
      const prelude = text.slice(at, open).split(';').at(-1)!.trim();
      const body = text.slice(open + 1, end - 1);
      if (/^@media\b/u.test(prelude)) walk(body, join(media, prelude), container);
      else if (/^@container\b/u.test(prelude)) walk(body, media, join(container, prelude));
      else if (/^@(supports|layer|scope)\b/u.test(prelude)) walk(body, media, container);
      else if (!prelude.startsWith('@')) found.push({ media, container, selectors: selectorList(prelude), body });
      at = end;
    }
  };
  walk(css, '', '');
  return found;
}

/** A rule that applies whenever the system asks for reduced motion, at
 * every width: that is its only condition. One narrowed by another
 * (`(min-width: 900px) and (prefers-reduced-motion: reduce)`, flat or
 * nested, or inside a container query) leaves the other widths moving. */
function underEveryReduce(rule: Rule): boolean {
  if (rule.container !== '') return false;
  const conditions = rule.media.split(/\s+and\s+|@media\s*/u).map((condition) => condition.trim()).filter((condition) => condition !== '');
  return conditions.length > 0 && conditions.every((condition) => /^\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)$/u.test(condition));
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

/** An opacity as a number from 0 to 1 (`0.5` or `50%`), or null for one
 * this guard cannot read (`var()`, `calc()`, …). */
function opacityValue(value: string): number | null {
  const plain = /^(\d*\.?\d+)(%?)$/u.exec(value.replace(/!important$/u, '').trim());
  return plain === null ? null : Number(plain[1]) / (plain[2] === '%' ? 100 : 1);
}

/** Every rule drawn below full opacity that is not allowed to be, and every
 * opacity this guard cannot read, allowed or not. */
function seeThrough(css: string, allowed: ReadonlySet<string>): readonly string[] {
  const found: string[] = [];
  for (const rule of rules(css)) {
    for (const match of rule.body.matchAll(/(^|[\s;{])opacity\s*:\s*([^;}]+)/gu)) {
      const text = match[2]!.trim();
      const value = opacityValue(text);
      for (const selector of rule.selectors) {
        if (value === null) found.push(`${selector} sets opacity to "${text}", which this guard cannot read: write a number`);
        else if (value < 1 && !allowed.has(selector)) found.push(`${selector} is drawn at opacity ${text}`);
      }
    }
  }
  return found;
}

/** A selector with every `:not(…)` taken out: the classes in one are the
 * ones the element does not wear. */
function withoutNot(selector: string): string {
  return selector.replace(/:not\((?:[^()]|\([^()]*\))*\)/gu, '');
}

/** The classes an element matched by this compound selector carries; a
 * BEM modifier (`a__b--c`) is always worn with its base (`a__b`). */
function classesOf(compound: string): readonly string[] {
  return [...withoutNot(compound).matchAll(/\.([\w-]+)/gu)].flatMap((match) => {
    const name = match[1]!;
    const base = name.split('--')[0]!;
    return base === name ? [name] : [name, base];
  });
}

/** Animated or transitioned selectors the reduced-motion block leaves moving. */
function movingUnderReduce(css: string): { readonly moving: readonly string[]; readonly loose: readonly string[] } {
  const all = rules(css);
  const reduce = all.filter(underEveryReduce);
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
    const compounds = withoutNot(selector).split(/\s*[>+~]\s*|\s+/u).filter((entry) => entry !== '');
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
    expect(keyframes(ROOM).map((frame) => frame.name)).toEqual(['plan-pulse', 'plan-chapter-next', 'plan-chapter-back', 'plan-chapter-flash']);
    for (const frame of [...keyframes(DECK), ...keyframes(ROOM)]) expect(frame.body, `@keyframes ${frame.name}`).not.toMatch(/opacity|filter/u);
  });

  it('slide a Blueprint chapter on by transform only, and light a spot by its shadow (owner ruling 2026-12-19)', () => {
    const body = new Map(keyframes(ROOM).map((frame) => [frame.name, frame.body]));
    const properties = (name: string): readonly string[] => [...new Set([...(body.get(name) ?? '').matchAll(/([a-z-]+)\s*:/gu)].map((match) => match[1]!))];
    expect(properties('plan-chapter-next')).toEqual(['transform']);
    expect(properties('plan-chapter-back')).toEqual(['transform']);
    expect(properties('plan-chapter-flash')).toEqual(['box-shadow']);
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

  it('keep a disabled button in the Plan room solid, while BUILD\'s shared rule stays as it is', () => {
    // BUILD's buttons dim when disabled; that rule is shared and left alone.
    const shared = rules(SHARED).filter((rule) => rule.media === '' && rule.selectors.includes('.pp-btn:disabled'));
    expect(shared.flatMap((rule) => [...rule.body.matchAll(/opacity\s*:\s*([^;}]+)/gu)].map((match) => opacityValue(match[1]!)))).toEqual([0.55]);
    // In the room a more specific rule puts it back at full opacity on a solid fill.
    const room = rules(ROOM).filter((rule) => rule.media === '' && rule.selectors.includes('.plan-page .pp-btn:disabled'));
    expect(room).toHaveLength(1);
    expect(room[0]!.body).toMatch(/(^|[\s;])opacity\s*:\s*1\s*;/u);
    expect(room[0]!.body).toMatch(/background\s*:\s*var\(--soft\)/u);
  });

  it('stop every animation and transition when the system asks for reduced motion', () => {
    const deck = movingUnderReduce(DECK);
    // The card, its thud, the tiles, buttons, stamp, box, end-screen rows,
    // dots and confetti all move when motion is on.
    expect(deck.moving.length).toBeGreaterThanOrEqual(10);
    expect(deck.loose).toEqual([]);
    // The room's animations — her working dot, a chapter sliding on, a spot
    // lit by a link — run only when motion is on.
    expect(movingUnderReduce(ROOM)).toEqual({ moving: [], loose: [] });
  });
});

describe('phone touch targets (#693 phase 6)', () => {
  const phoneRewrite = (css: string, selector: string, property: string): string[] => rules(css)
    .filter((rule) => rule.media.includes('max-width: 560px') && rule.selectors.includes(selector))
    .flatMap((rule) => [...rule.body.matchAll(new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([^;]+);`, 'gu'))].map((match) => match[1]!.trim()));
  it('makes the deck\'s quiet buttons and FOR YOU\'s plan links 44px tall on phones', () => {
    expect(phoneRewrite(DECK, '.plan-deck__btn--quiet', 'min-height')).toContain('44px');
    expect(phoneRewrite(DECK, '.plan-deck__proof summary', 'min-height')).toContain('44px');
    expect(phoneRewrite(SHARED, '.board-owner__plan-open', 'min-height')).toContain('44px');
  });
});

describe('the guards above read what they guard (#693)', () => {
  it('read an opacity in percent, and refuse one they cannot read', () => {
    expect(seeThrough('.plan-msg--live { opacity: 60% }', new Set())).toEqual(['.plan-msg--live is drawn at opacity 60%']);
    expect(seeThrough('.plan-msg--live { opacity: 100%; }', new Set())).toEqual([]);
    expect(seeThrough('.plan-deck__key { opacity: var(--dim, 0.5) }', DECK_SEE_THROUGH))
      .toEqual(['.plan-deck__key sets opacity to "var(--dim, 0.5)", which this guard cannot read: write a number']);
  });

  it('look inside @supports, @container and @layer, in the reduce block too', () => {
    // A statement before a rule is not part of the rule's selector.
    expect(seeThrough('@layer base, deck; .plan-deck__pick { opacity: 0.5 }', new Set())).toEqual(['.plan-deck__pick is drawn at opacity 0.5']);
    for (const group of ['@supports (display: grid)', '@container (min-width: 400px)', '@layer deck']) {
      expect(seeThrough(`@layer base, deck; ${group} { .plan-deck__pick { opacity: 0.5 } }`, new Set()), group).toEqual(['.plan-deck__pick is drawn at opacity 0.5']);
      expect(movingUnderReduce(`${group} { .plan-deck__card { animation: spin 1s } }`).loose, group).toEqual(['.plan-deck__card']);
    }
    // @supports and @layer narrow nothing by size: a still in one holds.
    for (const group of ['@supports (display: grid)', '@layer deck']) {
      const stilled = `.plan-deck__card { animation: spin 1s } @media (prefers-reduced-motion: reduce) { ${group} { .plan-deck__card { animation: none !important; transition: none !important; } } }`;
      expect(movingUnderReduce(stilled).loose, group).toEqual([]);
    }
  });

  it('count a reduce block narrowed by another condition as stilling only there, not at every width', () => {
    const moving = '.plan-deck__card { animation: spin 1s } ';
    const still = '.plan-deck__card { animation: none !important; transition: none !important; }';
    expect(movingUnderReduce(`${moving}@media (prefers-reduced-motion: reduce) { ${still} }`).loose).toEqual([]);
    for (const narrowed of [
      `@media (min-width: 900px) and (prefers-reduced-motion: reduce) { ${still} }`,
      `@media (min-width: 900px) { @media (prefers-reduced-motion: reduce) { ${still} } }`,
      `@media (prefers-reduced-motion: reduce) { @media (min-width: 900px) { ${still} } }`,
      `@media (prefers-reduced-motion: reduce) { @container (min-width: 400px) { ${still} } }`,
      `@media (min-width: 900px) and (prefers-reduced-motion: reduce) { .plan-deck__card { display: none } }`,
    ]) {
      expect(movingUnderReduce(moving + narrowed).loose, narrowed).toEqual(['.plan-deck__card']);
    }
  });

  it('read no class inside :not()', () => {
    const css = '.plan-deck__keys:not(.plan-deck__btn, .plan-deck__tile) { animation: spin 1s } '
      + '@media (prefers-reduced-motion: reduce) { .plan-deck__btn, .plan-deck__tile { animation: none !important; transition: none !important; } }';
    expect(movingUnderReduce(css).loose).toEqual(['.plan-deck__keys:not(.plan-deck__btn, .plan-deck__tile)']);
  });
});
