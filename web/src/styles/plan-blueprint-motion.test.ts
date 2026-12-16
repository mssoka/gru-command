import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * The Blueprint page's motion (#693 phase 2, step 2; owner rulings: butter
 * yellow, no muddy brown, and no motion under reduced motion). Its panel
 * and star move by transform only, nothing is drawn see-through, and under
 * reduced motion every selector that animates or transitions is stilled.
 *
 * The rule is the question deck's (plan-deck-motion.test.ts,
 * `movingUnderReduce`): its parser is copied here, not shared, so the two
 * guards can change apart; its own tests are there, and the last test here
 * checks this copy catches what it must.
 */

const CSS = readFileSync(new URL('./plan-blueprint.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//gu, '');

interface Rule {
  readonly media: string;
  readonly container: string;
  readonly selectors: readonly string[];
  readonly body: string;
}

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

function withoutNot(selector: string): string {
  return selector.replace(/:not\((?:[^()]|\([^()]*\))*\)/gu, '');
}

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

/** A hover that shifts a control, left shifting under reduced motion. */
function hoverShiftsUnderReduce(css: string): readonly string[] {
  const all = rules(css);
  const reset = new Set(all.filter(underEveryReduce).filter((rule) => /transform\s*:\s*none/u.test(rule.body)).flatMap((rule) => rule.selectors));
  return all
    .filter((rule) => rule.media === '' && /transform\s*:\s*(?!none)/u.test(rule.body))
    .flatMap((rule) => rule.selectors)
    .filter((selector) => selector.includes(':hover') && !reset.has(selector));
}

describe('the Blueprint page: motion', () => {
  it('moves by transform only: no keyframes or transition touch opacity, filter or a background, and nothing is see-through', () => {
    const frames = keyframes(CSS);
    expect(frames.map((frame) => frame.name)).toEqual(['plan-bp-open', 'plan-bp-pop']);
    for (const frame of frames) {
      const properties = [...frame.body.matchAll(/([\w-]+)\s*:/gu)].map((property) => property[1]);
      expect(properties.every((property) => property === 'transform'), `@keyframes ${frame.name}`).toBe(true);
    }
    for (const match of CSS.matchAll(/transition\s*:\s*([^;}]+)/gu)) {
      const value = match[1]!.replace(/!important/u, '').trim();
      if (value === 'none') continue;
      expect(value.split(',').every((part) => part.trim().startsWith('transform ')), value).toBe(true);
    }
    expect(CSS).not.toMatch(/(^|[\s;{])(opacity|filter)\s*:/u);
  });

  it('opens the panel with its move only while it carries the opening class', () => {
    const animated = rules(CSS).filter((rule) => rule.media === '' && /animation\s*:/u.test(rule.body));
    expect(animated.map((rule) => [rule.selectors, /plan-bp-\w+/u.exec(rule.body)?.[0]])).toEqual([
      [['.plan-bp__panel--opening'], 'plan-bp-open'],
      [['.plan-bp__idea[aria-busy=\'true\'] .plan-bp__star'], 'plan-bp-pop'],
    ]);
  });

  it('stills every animated or transitioned selector, and every hover shift, when the system asks for reduced motion', () => {
    const page = movingUnderReduce(CSS);
    // The panel opening, the star's pop and the two hover shifts move.
    expect(page.moving.length).toBeGreaterThanOrEqual(4);
    expect(page.loose).toEqual([]);
    expect(hoverShiftsUnderReduce(CSS)).toEqual([]);
  });

  it('catches a moving rule left loose, and a hover shift left in place', () => {
    // A transition and an animation added with no still under reduce.
    const added = `${CSS}\n.plan-bp__back { transition: transform 0.2s ease; }\n.plan-bp__comparebtn { animation: plan-bp-pop 0.3s; }`;
    expect(movingUnderReduce(added).loose).toEqual(['.plan-bp__back', '.plan-bp__comparebtn']);
    const unreset = CSS.replace(/\.plan-bp__abtn:hover,\s*\.plan-bp__idea:hover:not\(:disabled\) \{ transform: none; \}/u, '');
    expect(unreset).not.toBe(CSS);
    expect(hoverShiftsUnderReduce(unreset)).toEqual(['.plan-bp__abtn:hover', '.plan-bp__idea:hover:not(:disabled)']);
  });
});
