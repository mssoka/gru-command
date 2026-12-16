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

  it('keeps each part\'s Add a note quiet beside the plan\'s words, full strength when pointed at, focused, pressed or open, its ink 4.5:1 in both themes', () => {
    const quiet = declared('.pp-btn.plan-note-add');
    for (const rule of ['background: transparent', 'color: var(--muted)', 'border-color: transparent', 'box-shadow: inset 0 0 0 1.5px var(--muted)']) expect(quiet).toContain(rule);
    for (const state of [':hover', ':focus-visible', ':active', '[aria-expanded=\'true\']']) {
      const full = declared(`.pp-btn.plan-note-add${state}`);
      for (const rule of ['background: var(--card)', 'color: var(--ink)', 'border-color: var(--line)']) expect([state, full]).toEqual([state, expect.stringContaining(rule)]);
    }
    // Muted ink on the card a block sits on, and on the page, light and dark.
    const tokens = readFileSync(new URL('./tokens.css', import.meta.url), 'utf8');
    const themes = [tokens.slice(tokens.indexOf(':root'), tokens.indexOf('.dark {')), tokens.slice(tokens.indexOf('.dark {'))];
    const value = (theme: string, name: string): string => new RegExp(`--${name}:\\s*(#[0-9a-f]{6});`, 'iu').exec(theme)![1]!;
    const luminance = (hex: string): number => {
      const [r, g, b] = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const contrast = (a: string, b: string): number => {
      const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
      return (light! + 0.05) / (dark! + 0.05);
    };
    for (const theme of themes) {
      for (const behind of ['card', 'paper']) expect(contrast(value(theme, 'muted'), value(theme, behind))).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('gives the form the whole width of a requirement\'s row, not the column of its id', () => {
    expect(declared('.plan-bp__req > .plan-note-form')).toContain('grid-column: 1 / -1');
  });

  it('rings the focus as the page does where a write leaves it with no note: on Your notes, around its words, and on what closed a note', () => {
    expect(declared('.plan-notes__title')).toContain('width: fit-content');
    for (const selector of ['.plan-notes__title:focus-visible', '.plan-note__by-link:focus-visible']) {
      expect([selector, declared(selector)]).toEqual([selector, expect.stringContaining('outline: 3px solid var(--ink)')]);
    }
  });

  it('gives every control 44px on a phone, and keeps the bar clear of the system\'s selection menu on a touch screen', () => {
    const phone = '@media (max-width: 640px), (pointer: coarse)';
    for (const selector of ['.plan-note-add', '.plan-note__btn', '.plan-notes__sendbtn', '.plan-note-form__add', '.plan-note-form__cancel', '.plan-note-form__pick', '.plan-note-bar__add', '.plan-note__words', '.plan-note__by-link']) {
      expect([selector, declared(selector, phone)]).toEqual([selector, expect.stringContaining('min-height: 44px')]);
    }
    const touch = declared('.plan-note-bar', '@media (pointer: coarse)');
    expect(touch).toContain('position: fixed');
    expect(touch).toContain('bottom: calc(12px + env(safe-area-inset-bottom, 0px))');
  });
});
