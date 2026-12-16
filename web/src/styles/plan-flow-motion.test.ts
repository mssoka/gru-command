/**
 * The flow diagram moves by transform only (#693 phase 2; owner rulings:
 * motion is transform-only and off under reduced motion, butter yellow and
 * no muddy brown). Play's yellow marker, the lit step and the picked branch
 * are never faded: no keyframes and no transition touch anything but a
 * transform, the only thing drawn see-through is the switch's real checkbox
 * (hidden under its drawn track), and under reduced motion nothing in the
 * diagram or its large view moves. A keyframe the diagram uses is held to
 * that wherever it is defined (any of the page's sheets), and rules inside
 * @media, @supports and the like count as rules. The script's own glide
 * (web/src/ui/plan-flow.ts) moves steps by their transform and is skipped
 * under reduced motion too (web/src/ui/plan-flow.test.ts reads it mid-glide).
 */

import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const uncomment = (css: string): string => css.replace(/\/\*[\s\S]*?\*\//gu, '');
const CSS = uncomment(readFileSync(new URL('./plan-flow.css', import.meta.url), 'utf8'));
/** Every sheet the page loads: a keyframe may live in any of them. */
const SHEETS = readdirSync(new URL('.', import.meta.url)).filter((name) => name.endsWith('.css'))
  .map((name) => uncomment(readFileSync(new URL(`./${name}`, import.meta.url), 'utf8')));

/** The body of every block whose prelude matches, with nested blocks kept. */
function blocks(css: string, prelude: RegExp): readonly { readonly prelude: string; readonly body: string }[] {
  const found: { prelude: string; body: string }[] = [];
  let at = 0;
  for (let open = css.indexOf('{', at); open !== -1; open = css.indexOf('{', at)) {
    let depth = 1;
    let end = open + 1;
    for (; depth > 0 && end < css.length; end += 1) {
      if (css[end] === '{') depth += 1;
      if (css[end] === '}') depth -= 1;
    }
    const head = css.slice(at, open).split(/[;}]/u).at(-1)!.trim();
    const body = css.slice(open + 1, end - 1);
    if (prelude.test(head)) found.push({ prelude: head, body });
    // Walk into @media, @supports and the other grouping rules: their rules are rules too.
    if (/^@(media|supports|layer|container|document|scope)\b/u.test(head)) found.push(...blocks(body, prelude));
    at = end;
  }
  return found;
}

/** `property: value` pairs of a rule body (nested blocks left out). */
function declarations(body: string): readonly (readonly [string, string])[] {
  return body.replace(/\{[^{}]*\}/gu, '').split(';')
    .map((part) => part.trim()).filter((part) => part.includes(':'))
    .map((part) => [part.slice(0, part.indexOf(':')).trim(), part.slice(part.indexOf(':') + 1).trim()] as const);
}

/** The keyframes named `name` in any sheet. */
function keyframes(name: string): readonly { readonly prelude: string; readonly body: string }[] {
  return SHEETS.flatMap((sheet) => blocks(sheet, new RegExp(`^@keyframes\\s+${name}$`, 'u')));
}

/** The keyframe names an animation declaration plays. */
function played(property: string, value: string): readonly string[] {
  if (property === 'animation-name') return value.split(',').map((part) => part.trim()).filter((name) => name !== 'none');
  if (property !== 'animation') return [];
  return value.split(',').map((part) => part.trim().split(/\s+/u).find((word) => /^[a-z][\w-]*$/iu.test(word) && !TIMING_WORDS.has(word)) ?? '')
    .filter((name) => name !== '' && name !== 'none');
}
const TIMING_WORDS = new Set(['ease', 'ease-in', 'ease-out', 'ease-in-out', 'linear', 'step-start', 'step-end', 'infinite', 'normal', 'reverse',
  'alternate', 'alternate-reverse', 'forwards', 'backwards', 'both', 'running', 'paused', 'none', 'var']);

describe('the flow diagram moves by transform only', () => {
  it('every keyframe it plays, from whichever sheet, sets a transform and nothing else', () => {
    const names = [...new Set(blocks(CSS, /^[^@]/u).flatMap((rule) => declarations(rule.body).flatMap(([property, value]) => played(property, value))))];
    expect(names.sort()).toEqual(['plan-flow-nudge', 'plan-flow-pop', 'plan-flow-ripple', 'plan-flow-rise']);
    for (const name of names) {
      const frames = keyframes(name);
      expect(frames.length, `@keyframes ${name} is defined`).toBeGreaterThan(0);
      for (const frame of frames) {
        const steps = blocks(frame.body, /./u);
        expect(steps.length, frame.prelude).toBeGreaterThan(0);
        for (const step of steps) {
          expect(declarations(step.body).map(([property]) => property), `${frame.prelude} ${step.prelude}`).toEqual(declarations(step.body).map(() => 'transform'));
        }
      }
    }
  });

  it('every transition names a transform and nothing else', () => {
    const transitions = blocks(CSS, /^[^@]/u).flatMap((rule) => declarations(rule.body)
      .filter(([property]) => property.startsWith('transition'))
      .map(([property, value]) => ({ rule: rule.prelude, property, value })));
    expect(transitions.length).toBeGreaterThan(0);
    for (const { rule, property, value } of transitions) {
      if (property === 'transition-property') expect(value, rule).toBe('transform');
      else if (property === 'transition') {
        if (value.startsWith('none')) continue;
        for (const part of value.split(',')) expect(part.trim().split(/\s+/u)[0], rule).toBe('transform');
      } else expect(property, rule).toMatch(/^transition-(duration|timing-function|delay)$/u);
    }
  });

  it('draws nothing see-through but the switch\'s real checkbox, and filters nothing, the page behind included', () => {
    const seeThrough = blocks(CSS, /^[^@]/u)
      .filter((rule) => declarations(rule.body).some(([property, value]) => (/^(fill-|stroke-)?opacity$/u.test(property) && value !== '1') || /^(-webkit-)?(backdrop-)?filter$/u.test(property) || property === 'mix-blend-mode'))
      .map((rule) => rule.prelude);
    expect(seeThrough).toEqual(['.plan-flow__switch-input']);
  });

  it('the large view is solid: the page\'s yellows never show through a veil', () => {
    const backgrounds = (selector: string): readonly string[] => blocks(CSS, new RegExp(`^${selector.replace(/[.]/gu, '\\.')}$`, 'u'))
      .flatMap((rule) => declarations(rule.body).filter(([property]) => /^background(-color)?$/u.test(property)).map(([, value]) => value));
    expect(backgrounds('.plan-flow-layer')).toEqual(['var(--paper)']);
    expect(backgrounds('.plan-flow-layer__box')).toEqual(['var(--card)']);
  });

  it('a lane name\'s backing is solid and in its lane\'s own colour, so a road passes behind the name', () => {
    const fill = (selector: string): readonly string[] => blocks(CSS, new RegExp(`^${selector.replace(/[.]/gu, '\\.')}$`, 'u'))
      .flatMap((rule) => declarations(rule.body).filter(([property]) => property === 'fill' || property === 'opacity' || property === 'fill-opacity').map(([property, value]) => `${property}: ${value}`));
    expect(fill('.plan-flow__lane-name-back')).toEqual(fill('.plan-flow__lane-bg'));
    // The app lane's band is see-through over the road's card; its name's
    // backing is the same colour made solid, light and dark alike.
    expect(fill('.plan-flow__lane--app .plan-flow__lane-bg')).toEqual(['fill: var(--pf-lane-app)']);
    expect(fill('.plan-flow__lane--app .plan-flow__lane-name-back')).toEqual(['fill: var(--pf-lane-app-solid)']);
    for (const prelude of [/^\.plan-flow$/u, /^\.dark \.plan-flow$/u]) {
      const tokens = new Map(blocks(CSS, prelude).flatMap((rule) => declarations(rule.body)));
      const band = /^rgba\((\d+), (\d+), (\d+), ([\d.]+)\)$/u.exec(tokens.get('--pf-lane-app') ?? '');
      const solid = /^color-mix\(in srgb, rgb\((\d+), (\d+), (\d+)\) ([\d.]+)%, var\(--card\)\)$/u.exec(tokens.get('--pf-lane-app-solid') ?? '');
      expect([band?.slice(1, 4), Number(band?.[4]) * 100]).toEqual([solid?.slice(1, 4), Number(solid?.[4])]);
    }
    // A lane behind the scenes is a dashed outline on the road's own card.
    expect(fill('.plan-flow__lane--behind .plan-flow__lane-name-back')).toEqual(['fill: var(--card)']);
    const view = blocks(CSS, /^\.plan-flow__view$/u).flatMap((rule) => declarations(rule.body)).filter(([property]) => property === 'background');
    expect(view).toEqual([['background', 'var(--card)']]);
  });

  it('keeps the drawing\'s place, unseen, while an earlier version is read, and breaks a long name in the heading rather than run it under Close', () => {
    const rule = (selector: string): readonly (readonly [string, string])[] => blocks(CSS, new RegExp(`^${selector.replace(/[.]/gu, '\\.')}$`, 'u')).flatMap((one) => declarations(one.body));
    expect(rule('.plan-doc__flow.is-waiting')).toEqual([['visibility', 'hidden']]);
    expect(rule('.plan-flow__heading')).toContainEqual(['overflow-wrap', 'anywhere']);
  });

  it('a branch\'s words take a tap over their whole target, words and margin alike', () => {
    const hit = blocks(CSS, /^\.plan-flow__pill-hit$/u).flatMap((rule) => declarations(rule.body));
    // An SVG shape with no fill takes no pointer: the target is filled, just not seen.
    expect(hit).toContainEqual(['fill', 'transparent']);
    expect(hit.filter(([property]) => property === 'pointer-events')).toEqual([]);
  });

  it('under reduced motion nothing in the diagram or its large view animates or transitions, the root and the layer included', () => {
    const reduced = blocks(CSS, /^@media \(prefers-reduced-motion: reduce\)$/u);
    expect(reduced).toHaveLength(1);
    const rule = blocks(reduced[0]!.body, /^\.plan-flow\b/u)[0]!;
    const covered = rule.prelude.split(',').map((selector) => selector.trim());
    expect(covered).toEqual(['.plan-flow', '.plan-flow *', '.plan-flow *::before', '.plan-flow *::after', '.plan-flow-layer', '.plan-flow-layer *']);
    expect(declarations(rule.body)).toEqual([['animation', 'none !important'], ['transition', 'none !important']]);
    // Everything that moves is the root, the layer, or inside one of them.
    const moving = blocks(CSS, /^[^@]/u).filter((one) => declarations(one.body).some(([property, value]) => /^(animation|transition)/u.test(property) && !value.startsWith('none')));
    for (const one of moving) {
      for (const selector of one.prelude.split(',').map((part) => part.trim())) {
        const subject = selector.split(/\s+|>/u).filter((part) => part !== '').at(-1)!;
        // The root, the layer or a part of one: .plan-flow-hint is neither.
        expect(subject, selector).toMatch(/^\.plan-flow(-layer)?(__[\w-]+)?(?![\w-])/u);
      }
    }
  });
});

describe('one page with the Blueprint: its rings', () => {
  it('rings every button, switch, step, note and title the focus lands on in ink, as the Blueprint page does, and leaves the box its one yellow ring', () => {
    const rings = blocks(CSS, /:focus-visible/u).flatMap(({ prelude, body }) => declarations(body)
      .filter(([property]) => property.startsWith('outline'))
      .map(([property, value]) => `${prelude} → ${property}: ${value}`));
    expect(rings.filter((ring) => !/outline: 3px solid var\(--ink\)|outline-offset|outline-color: transparent/u.test(ring) && !ring.startsWith('.plan-flow__talk-box:focus-visible')))
      .toEqual([]);
    expect(rings.filter((ring) => ring.startsWith('.plan-flow__talk-box:focus-visible') && ring.includes('outline:'))).toEqual(['.plan-flow__talk-box:focus-visible → outline: 3px solid var(--work)']);
    // A step's ring, focused or open, is drawn in the SVG: in ink too, so it shows on the step Play lights yellow.
    expect(blocks(CSS, /^\.plan-flow__ring$/u).flatMap(({ body }) => declarations(body).filter(([property]) => property === 'stroke'))).toEqual([['stroke', 'var(--ink)']]);
  });
});
