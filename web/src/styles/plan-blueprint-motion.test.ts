import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * The Blueprint page's motion (#693 phase 2, step 2; owner rulings:
 * butter yellow, no muddy brown, and motion off under reduced motion). Its
 * panel and star move by transform only, nothing fades, and under reduced
 * motion nothing moves. This suite reads the real CSS.
 */

describe('the Blueprint page: motion', () => {
  const css = readFileSync(new URL('./plan-blueprint.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//gu, '');

  it('moves by transform only, and not at all when the system asks for reduced motion', () => {
    for (const match of css.matchAll(/@keyframes\s+[\w-]+\s*\{([\s\S]*?\})\s*\}/gu)) {
      const properties = [...match[1]!.matchAll(/([\w-]+)\s*:/gu)].map((property) => property[1]);
      expect(properties.every((property) => property === 'transform'), match[0]).toBe(true);
    }
    for (const match of css.matchAll(/transition\s*:\s*([^;]+);/gu)) {
      const value = match[1]!.trim();
      if (value === 'none') continue;
      expect(value.split(',').every((part) => part.trim().startsWith('transform ')), value).toBe(true);
    }
    expect(css).not.toMatch(/opacity|filter\s*:/u);
    const reduced = /@media \(prefers-reduced-motion: reduce\) \{([\s\S]*)\}\s*$/u.exec(css)?.[1] ?? '';
    expect(reduced).toMatch(/\.plan-bp__panel,\s*\.plan-bp__idea\[aria-busy='true'\] \.plan-bp__star \{ animation: none; \}/u);
    expect(reduced).toMatch(/\.plan-bp__abtn,\s*\.plan-bp__idea \{ transition: none; \}/u);
  });
});
