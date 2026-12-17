import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * Research's look (#693 phase 4): Challenge's colours and motion, all from
 * the house tokens; motion by transform only and none under reduced
 * motion; on a phone every control at least 44px.
 */

const CSS = readFileSync(new URL('./plan-research.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//gu, '');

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

describe('plan research: the look', () => {
  it('takes every colour from the house tokens: blue for what goes to Margo, green for enough, coral for trouble', () => {
    expect(CSS.match(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/giu)).toBeNull();
    expect(declared('.plan-research__send')).toContain('background: var(--rev)');
    expect(declared('.plan-research__stamp--note')).toContain('background: var(--rev)');
    expect(declared('.plan-research__found--enough')).toContain('background: var(--done)');
    expect(declared('.plan-research__quote')).toContain('border-left: 4px solid var(--alert)');
  });

  it('moves by transform only, and not at all under reduced motion', () => {
    const frames = [...CSS.matchAll(/@keyframes\s+[\w-]+\s*\{([\s\S]*?\})\s*\}/gu)].map((match) => match[1] ?? '');
    expect(frames.length).toBeGreaterThan(0);
    for (const body of frames) {
      const properties = [...body.matchAll(/([\w-]+)\s*:/gu)].map((match) => match[1]);
      expect(new Set(properties)).toEqual(new Set(['transform']));
    }
    const still = '@media (prefers-reduced-motion: reduce)';
    for (const selector of ['.plan-research__ask', '.plan-research__trouble', '.plan-research__end', '.plan-research__unreadable']) {
      expect(declared(selector, still)).toContain('animation: none !important');
    }
    expect(declared('.plan-research__card', still)).toContain('transition: none !important');
  });

  it('keeps a long hint from widening the ask past a phone', () => {
    expect(declared('.plan-research__ask')).toContain('grid-template-columns: minmax(0, 1fr)');
    for (const selector of ['.plan-research__hint', '.plan-research__fine', '.plan-research__count']) {
      expect(declared(selector)).toContain('overflow-wrap: anywhere');
      expect(declared(selector)).toContain('min-width: 0');
    }
  });

  it('makes every control 44px tall at a phone\'s width, holds a write\'s buttons without hiding them, and keeps the card clear of the bar on top', () => {
    const phone = '@media (max-width: 560px)';
    for (const selector of ['.plan-research__stop', '.plan-research__acts .pp-btn', '.plan-research__away']) {
      expect([selector, declared(selector, phone)]).toEqual([selector, expect.stringContaining('min-height: 44px')]);
    }
    expect(declared('.plan-research [aria-disabled=\'true\']')).toContain('opacity: 0.6');
    expect(declared('.plan-research__ask')).toContain('scroll-margin-top: calc(var(--chrome-h, 100px) + 12px)');
    expect(declared('.plan-research__card')).toContain('scroll-margin-top: calc(var(--chrome-h, 100px) + 12px)');
    expect(declared('.plan-research .plan-research--again')).toContain('animation: none');
  });
});
