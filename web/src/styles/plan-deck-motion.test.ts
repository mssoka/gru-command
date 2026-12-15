/**
 * The question deck never fades a yellow (#693; owner ruling: butter yellow,
 * no muddy brown). Margo's pick, "Lock it in" in the dark theme and the
 * "Margo recommends" line are yellow; seen through any transparency on the
 * dark card they read as mustard. So the deck moves by transform only: no
 * keyframes and no transition touch opacity, filter or a background, and
 * only the stacked card edges and the number badges are drawn below full
 * opacity, neither of them yellow.
 *
 * This suite reads the real CSS; the browser e2e (web/e2e/plan-room.spec.ts,
 * "dark theme: no deck control fades…") watches the same thing live.
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const CSS = readFileSync(new URL('./plan-deck.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//gu, '');

/** Rules allowed below full opacity: none of them is a yellow surface. */
const SEE_THROUGH = new Set([
  '.plan-deck__card::before',
  '.plan-deck__card::after',
  '.plan-deck__key',
  '.plan-deck__tile--on .plan-deck__key',
]);

function keyframes(): readonly { readonly name: string; readonly body: string }[] {
  const found: { name: string; body: string }[] = [];
  const start = /@keyframes\s+([\w-]+)\s*\{/gu;
  for (let match = start.exec(CSS); match !== null; match = start.exec(CSS)) {
    let depth = 1;
    let at = start.lastIndex;
    while (depth > 0 && at < CSS.length) {
      if (CSS[at] === '{') depth += 1;
      if (CSS[at] === '}') depth -= 1;
      at += 1;
    }
    found.push({ name: match[1]!, body: CSS.slice(start.lastIndex, at - 1) });
  }
  return found;
}

describe('the question deck moves without fading (#693)', () => {
  it('has no keyframes that change opacity or filter', () => {
    const frames = keyframes();
    expect(frames.map((frame) => frame.name)).toEqual(expect.arrayContaining(['plan-deck-card-in', 'plan-deck-stamp', 'plan-deck-fly']));
    for (const frame of frames) expect(frame.body, `@keyframes ${frame.name}`).not.toMatch(/opacity|filter/u);
  });

  it('transitions transform and shadow only, never opacity, filter, a background or all', () => {
    const transitions = [...CSS.matchAll(/transition\s*:\s*([^;]+);/gu)].map((match) => match[1]!.trim());
    expect(transitions.length).toBeGreaterThan(0);
    for (const value of transitions) {
      if (value.startsWith('none')) continue;
      expect(value).not.toMatch(/opacity|filter|background|\ball\b/u);
    }
  });

  it('draws nothing below full opacity but the card edges and the number badges, and filters nothing', () => {
    expect(CSS).not.toMatch(/(^|[\s;{])filter\s*:/u);
    // Innermost rules only: @media and @keyframes wrappers hold no declarations.
    for (const [, selectors, body] of CSS.matchAll(/([^{}]+)\{([^{}]*)\}/gu)) {
      const opacity = /(^|[\s;])opacity\s*:\s*([\d.]+)/u.exec(body!);
      if (opacity === null || Number(opacity[2]) >= 1) continue;
      for (const selector of selectors!.split(',').map((entry) => entry.trim())) {
        expect(SEE_THROUGH.has(selector), `${selector} is drawn at opacity ${opacity[2]}`).toBe(true);
      }
    }
  });
});
