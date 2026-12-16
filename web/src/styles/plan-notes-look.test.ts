import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * The notes' look (#693 phase 4; owner rulings: the house colours carry
 * meaning, motion by transform only and none under reduced motion, and on
 * a phone every control at least 44px). This suite reads the real CSS.
 */

const CSS = readFileSync(new URL('./plan-notes.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//gu, '');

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

describe('plan notes: the look', () => {
  it('takes every colour from the house tokens', () => {
    expect(CSS.match(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/giu)).toBeNull();
    expect(declared('.plan-note__mark')).toContain('background: var(--rev)');
    expect(declared('.plan-note--done .plan-note__closing')).toContain('var(--done)');
    expect(declared('.plan-note--replied .plan-note__closing')).toContain('var(--work)');
  });

  it('moves by transform only, and not at all under reduced motion', () => {
    const frames = [...CSS.matchAll(/@keyframes\s+[\w-]+\s*\{([\s\S]*?\})\s*\}/gu)].map((match) => match[1] ?? '');
    expect(frames.length).toBeGreaterThan(0);
    for (const body of frames) {
      const properties = [...body.matchAll(/([\w-]+)\s*:/gu)].map((match) => match[1]);
      expect(new Set(properties)).toEqual(new Set(['transform']));
    }
    const still = '@media (prefers-reduced-motion: reduce)';
    for (const selector of ['.plan-note-form', '.plan-note-bar']) {
      expect(declared(selector)).toContain('animation');
      expect(declared(selector, still)).toContain('animation: none !important');
    }
  });

  it('gives every control 44px on a phone, and keeps the bar clear of the system\'s selection menu on a touch screen', () => {
    const phone = '@media (max-width: 640px), (pointer: coarse)';
    for (const selector of ['.plan-note-add', '.plan-note__btn', '.plan-notes__sendbtn', '.plan-note-form__add', '.plan-note-form__cancel', '.plan-note-form__pick', '.plan-note-bar__add', '.plan-note__words']) {
      expect([selector, declared(selector, phone)]).toEqual([selector, expect.stringContaining('min-height: 44px')]);
    }
    const touch = declared('.plan-note-bar', '@media (pointer: coarse)');
    expect(touch).toContain('position: fixed');
    expect(touch).toContain('bottom: calc(12px + env(safe-area-inset-bottom, 0px))');
  });
});
