import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * The Blueprint page's look where a theme or a finger decides it (#693
 * phase 2, step 2, review round 1). The rings on yellow use the ink, which
 * flips with the theme (the line colour is near the card in dark); new
 * words in Compare are underlined, not green alone; no text is below 11px;
 * an idea chip reads as live in dark and as read-only when it is; the
 * pickers and the box keep the room's one yellow ring; and on a phone every
 * control is at least 44px. Its sizes on a real phone are checked in
 * web/e2e/plan-blueprint.spec.ts. This suite reads the real CSS.
 */

const CSS = readFileSync(new URL('./plan-blueprint.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//gu, '');

/** The declarations of every rule whose selector list holds `selector`,
 * inside the media query `media` (or at the top level when it is ''). */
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

const PHONE = '@media (max-width: 640px), (pointer: coarse)';

describe('the Blueprint page: its look in both themes and on a phone', () => {
  it('draws the rings on yellow in ink, which shows in dark too', () => {
    for (const selector of ['.plan-bp__assume--open', '.plan-bp__assume:focus-visible', '.plan-bp__says:focus-visible']) {
      expect(declared(selector), selector).toMatch(/outline:\s*[\d.]+px solid var\(--ink\)/u);
    }
    expect(CSS).not.toMatch(/outline:[^;]*var\(--line\)/u);
  });

  it('gives a button, and each line the focus is moved to, an ink ring, and leaves the pickers and the box their one yellow ring', () => {
    for (const selector of ['.plan-bp .pp-btn:focus-visible', '.plan-bp__abtn:focus-visible', '.plan-bp__idea:focus-visible', '.plan-bp__count:focus-visible', '.plan-bp__tookout:focus-visible']) {
      expect(declared(selector), selector).toMatch(/outline:\s*3px solid var\(--ink\)/u);
    }
    expect(declared('.plan-bp__select:focus-visible')).toBe('');
    expect(declared('.plan-bp__input:focus-visible')).toBe('');
  });

  it('underlines the words Compare marks new, and strikes the ones it marks removed', () => {
    expect(declared('.plan-bp__ins')).toMatch(/text-decoration:\s*underline/u);
    expect(declared('.plan-bp__del')).toMatch(/text-decoration:\s*line-through/u);
  });

  it('sets no text below 11px, in px, rem or em (16px to the em)', () => {
    const sizes = [...CSS.matchAll(/font-size:\s*([\d.]+)(px|rem|em)\b/gu)].map((match) => Number(match[1]) * (match[2] === 'px' ? 1 : 16));
    expect(sizes.length).toBeGreaterThan(0);
    expect(sizes.filter((size) => size < 11)).toEqual([]);
    // Any other unit would slip past this reading: there is none.
    expect([...CSS.matchAll(/font-size:\s*([^;}]+)/gu)].map((match) => match[1]!.trim()).filter((value) => !/^[\d.]+(px|rem|em)$/u.test(value) && value !== 'inherit')).toEqual([]);
  });

  it('draws an idea chip in ink while it can be starred, and in the muted colour when it cannot', () => {
    expect(declared('.plan-bp__idea')).toMatch(/color:\s*var\(--ink\)/u);
    expect(declared('.plan-bp__idea')).toMatch(/border:\s*2\.5px dashed var\(--ink\)/u);
    expect(declared('.plan-bp__idea:disabled')).toMatch(/color:\s*var\(--muted\)/u);
    expect(declared('.plan-bp__idea:disabled')).toMatch(/border-color:\s*var\(--line\)/u);
  });

  it('makes every control at least 44px on a phone or a touch screen', () => {
    for (const selector of ['.plan-bp__abtn', '.plan-bp__select', '.plan-bp__comparebtn', '.plan-bp__back', '.plan-bp__cdone', '.plan-bp__keepbtn', '.plan-bp__change', '.plan-bp__ask', '.plan-bp__idea']) {
      expect(declared(selector, PHONE), selector).toMatch(/min-height:\s*44px/u);
    }
    expect(declared('.plan-bp__close', PHONE)).toMatch(/width:\s*44px;\s*height:\s*44px/u);
  });
});
