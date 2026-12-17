import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * Margo's pictures never fade (#693 phase 5; the Plan room's rule: butter
 * yellow, no muddy brown). A drawing with yellow in it seen through any
 * transparency reads as mustard, so a flip and the large view move by
 * transform only, and not at all under reduced motion. This reads the real
 * CSS; the browser e2e (web/e2e/plan-pictures.spec.ts) watches a flip live.
 */

describe('the stylesheet', () => {
  it('never fades: a flip and the large view move by transform only, and not at all under reduced motion', () => {
    const css = readFileSync(new URL('../styles/plan-pictures.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//gu, '');
    expect(css).not.toMatch(/opacity|filter|transition:[^;]*background/u);
    const keyframes = [...css.matchAll(/@keyframes\s+([\w-]+)\s*\{([\s\S]*?\}\s*)\}/gu)];
    expect(keyframes.map((frame) => frame[1])).toEqual(['plan-fig-in', 'plan-fig-pop']);
    for (const [, , body] of keyframes) expect([...body!.matchAll(/([\w-]+)\s*:/gu)].map((property) => property[1])).toEqual(['transform', 'transform']);
    const reduced = /@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?\})\s*\}/gu;
    expect([...css.matchAll(reduced)].map((block) => block[1]!.replace(/\s+/gu, ' ').trim())).toEqual([
      '.plan-fig__in { animation: none; }',
      '.gru-modal__card.plan-fig-large__card { animation: none; }',
    ]);
  });
});
