/**
 * The flow diagram moves by transform only (#693 phase 2; owner rulings:
 * motion is transform-only and off under reduced motion, butter yellow and
 * no muddy brown). Play's yellow marker, the lit step and the picked branch
 * are never faded: no keyframes and no transition touch anything but a
 * transform, the only thing drawn see-through is the switch's real checkbox
 * (hidden under its drawn track), and under reduced motion nothing in the
 * diagram moves. The script's own glide (web/src/ui/plan-flow.ts) moves
 * steps by their transform and is skipped under reduced motion too
 * (web/src/ui/plan-flow.test.ts runs with it).
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const CSS = readFileSync(new URL('./plan-flow.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//gu, '');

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
    // Walk into @media: its rules are rules too.
    if (/^@media\b/u.test(head)) found.push(...blocks(body, prelude));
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

describe('the flow diagram moves by transform only', () => {
  it('every keyframe sets a transform and nothing else', () => {
    const frames = blocks(CSS, /^@keyframes\b/u);
    expect(frames.map((frame) => frame.prelude)).toEqual(['@keyframes plan-flow-pop', '@keyframes plan-flow-nudge', '@keyframes plan-flow-ripple']);
    for (const frame of frames) {
      const steps = blocks(frame.body, /./u);
      expect(steps.length, frame.prelude).toBeGreaterThan(0);
      for (const step of steps) {
        expect(declarations(step.body).map(([property]) => property), `${frame.prelude} ${step.prelude}`).toEqual(declarations(step.body).map(() => 'transform'));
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

  it('draws nothing see-through but the switch\'s real checkbox, and filters nothing', () => {
    const seeThrough = blocks(CSS, /^[^@]/u)
      .filter((rule) => declarations(rule.body).some(([property, value]) => (property === 'opacity' && value !== '1') || property === 'filter' || property === 'mix-blend-mode'))
      .map((rule) => rule.prelude);
    expect(seeThrough).toEqual(['.plan-flow__switch-input']);
  });

  it('under reduced motion nothing in the diagram animates or transitions', () => {
    const reduced = blocks(CSS, /^@media \(prefers-reduced-motion: reduce\)$/u);
    expect(reduced).toHaveLength(1);
    const rule = blocks(reduced[0]!.body, /^\.plan-flow \*/u)[0]!;
    expect(rule.prelude.replace(/\s+/gu, ' ')).toBe('.plan-flow *, .plan-flow *::before, .plan-flow *::after');
    expect(declarations(rule.body)).toEqual([['animation', 'none !important'], ['transition', 'none !important']]);
  });
});
