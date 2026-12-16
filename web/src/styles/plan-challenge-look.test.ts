import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * Challenge's look (#693 phase 4, look B; owner rulings: the house colours
 * carry meaning, coral for what could sink it; motion by transform only and
 * none under reduced motion; on a phone every control at least 44px). This
 * suite reads the real CSS.
 */

const CSS = readFileSync(new URL('./plan-challenge.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//gu, '');

/** The body of every rule (not keyframes) whose selector list holds
 * `selector`, inside the media query `media` ('' at the top level). */
function declared(selector: string, media = ''): string {
  const found: string[] = [];
  const walk = (text: string, inside: string): void => {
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
      else if (!prelude.startsWith('@') && inside === media && prelude.split(',').map((entry) => entry.trim()).includes(selector)) found.push(body);
      at = end;
    }
  };
  walk(CSS, '');
  return found.join(';');
}

describe('plan challenge: the look', () => {
  it('takes every colour from the house tokens: coral for a finding\'s words, blue for what goes to Margo', () => {
    expect(CSS.match(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/giu)).toBeNull();
    expect(declared('.plan-challenge__mark')).toContain('background: var(--alert)');
    expect(declared('.plan-challenge__send')).toContain('background: var(--rev)');
    expect(declared('.plan-challenge__stamp--note')).toContain('background: var(--rev)');
  });

  it('moves by transform only, and not at all under reduced motion', () => {
    const frames = [...CSS.matchAll(/@keyframes\s+[\w-]+\s*\{([\s\S]*?\})\s*\}/gu)].map((match) => match[1] ?? '');
    expect(frames.length).toBeGreaterThan(0);
    for (const body of frames) {
      const properties = [...body.matchAll(/([\w-]+)\s*:/gu)].map((match) => match[1]);
      expect(new Set(properties)).toEqual(new Set(['transform']));
    }
    const still = '@media (prefers-reduced-motion: reduce)';
    for (const selector of ['.plan-challenge__ask', '.plan-challenge__said', '.plan-challenge__sofar', '.plan-challenge__end']) {
      expect(declared(selector)).toContain('animation');
      expect(declared(selector, still)).toContain('animation: none !important');
    }
    for (const selector of ['.plan-challenge__stamp', '.plan-challenge__card']) expect(declared(selector, still)).toContain('transition: none !important');
  });

  it('makes every control 44px tall at a phone\'s width, and holds a write\'s buttons without hiding them', () => {
    const phone = '@media (max-width: 560px)';
    for (const selector of ['.plan-challenge__go', '.plan-challenge__stop', '.plan-challenge__acts .pp-btn', '.plan-challenge__away']) {
      expect([selector, declared(selector, phone)]).toEqual([selector, expect.stringContaining('min-height: 44px')]);
    }
    expect(declared('.plan-challenge [aria-disabled=\'true\']')).toContain('opacity: 0.6');
  });

  it('brings a card into view with its head clear of the bar on top, and sets a long finding as a paragraph', () => {
    expect(declared('.plan-challenge__card')).toContain('scroll-margin-top: calc(var(--chrome-h, 100px) + 12px)');
    expect(declared('.plan-challenge__says--long')).toContain('font-weight: 600');
    expect(declared('.plan-challenge__sofar')).toContain('border-left: 8px solid var(--work)');
    // Drawn again when the plan is read, a box does not come in again.
    expect(declared('.plan-challenge .plan-challenge--again')).toContain('animation: none');
  });
});
