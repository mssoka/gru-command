import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * The build plan's Approve box when the plan is ready (#693 phase 3): the
 * owner's butter yellow with dark ink in both themes, never a yellow mixed
 * into the dark card (owner ruling: no muddy brown), and what it holds
 * readable on it. Reads the real CSS.
 */

const TOKENS = readFileSync(new URL('./tokens.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//gu, '');
const WAVES = readFileSync(new URL('./plan-waves.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//gu, '');

class LookTestError extends Error {
  override readonly name = 'LookTestError';
}

function rule(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const match = new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`, 'u').exec(css);
  if (match === null) throw new LookTestError(`no "${selector}" rule`);
  return match[1]!;
}

function declared(body: string, property: string): string {
  const all = [...body.matchAll(new RegExp(`(?:^|[;\\s])${property}\\s*:\\s*([^;]+);`, 'gu'))];
  if (all.length === 0) throw new LookTestError(`no ${property}`);
  return all.at(-1)![1]!.trim();
}

/** The value of a token in the light theme (`:root`) and in the dark one. */
function token(name: string): readonly [string, string] {
  const found = [...TOKENS.matchAll(new RegExp(`--${name}\\s*:\\s*([^;]+);`, 'gu'))].map((match) => match[1]!.trim());
  if (found.length === 0) throw new LookTestError(`no --${name} token`);
  return [found[0]!, found.at(-1)!];
}

function rgb(hex: string): readonly [number, number, number] {
  const match = /^#([0-9a-f]{6})$/iu.exec(hex);
  if (match === null) throw new LookTestError(`"${hex}" is not a solid colour`);
  return [0, 2, 4].map((at) => parseInt(match[1]!.slice(at, at + 2), 16)) as unknown as readonly [number, number, number];
}

function contrast(a: string, b: string): number {
  const luminance = (hex: string): number => {
    const [r, g, bl] = rgb(hex).map((c) => (c / 255 <= 0.03928 ? c / 255 / 12.92 : ((c / 255 + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * bl!;
  };
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light! + 0.05) / (dark! + 0.05);
}

describe('Approve, when the build plan is ready', () => {
  const ready = rule(WAVES, '.plan-waves__approve.is-ready');

  it('is butter yellow in both themes, never a yellow mixed into the card', () => {
    expect(declared(ready, 'background')).toBe('var(--gru-soft)');
    const [light, dark] = token('gru-soft');
    expect(light).toBe(dark);
  });

  it('holds its own ink, muted ink and line, readable on the butter in both themes', () => {
    const butter = token('gru-soft')[1];
    expect(contrast(declared(ready, '--ink'), butter)).toBeGreaterThanOrEqual(7);
    expect(contrast(declared(ready, '--muted'), butter)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(declared(ready, '--line'), butter)).toBeGreaterThanOrEqual(3);
    // A hold or a button inside sits on the box's own card, in its ink.
    expect(contrast(declared(ready, '--ink'), declared(ready, '--card'))).toBeGreaterThanOrEqual(7);
    expect(contrast(declared(ready, '--muted'), declared(ready, '--card'))).toBeGreaterThanOrEqual(4.5);
    expect(declared(ready, 'color')).toBe('var(--ink)');
    expect(declared(ready, 'border-color')).toBe('var(--line)');
  });
});

describe('a heist ready for the owner to merge', () => {
  it('is green, as on the board, and a filled chip, which merged is not; coral is for a heist that stopped', () => {
    expect(declared(rule(WAVES, '.plan-waves__chip--you'), 'background')).toBe('var(--done)');
    expect(declared(rule(WAVES, ".plan-waves__card[data-tone='you']::before,\n.plan-waves__card[data-tone='done']::before"), 'background')).toBe('var(--done)');
    expect(declared(rule(WAVES, '.plan-waves__chip--stopped'), 'background')).toBe('var(--alert)');
    expect(declared(rule(WAVES, ".plan-waves__card[data-tone='stopped']::before"), 'background')).toBe('var(--band-needs-you)');
    expect(() => rule(WAVES, '.plan-waves__chip--done')).toThrow(LookTestError);
  });
});

describe('the ticks', () => {
  const BOXES = '.plan-waves__tick-box, .plan-waves__copy-box';

  it("are drawn from the house tokens, never the browser's own box: an ink outline on the card, ink with a card-coloured tick when ticked", () => {
    const box = rule(WAVES, BOXES);
    expect([declared(box, 'appearance'), declared(box, 'border'), declared(box, 'background')]).toEqual(['none', '2.5px solid var(--ink)', 'var(--card)']);
    expect(declared(rule(WAVES, '.plan-waves__tick-box:checked, .plan-waves__copy-box:checked'), 'background')).toBe('var(--ink)');
    expect(declared(rule(WAVES, '.plan-waves__tick-box::before, .plan-waves__copy-box::before'), 'background')).toBe('var(--card)');
    expect(WAVES).not.toMatch(/accent-color/u);
  });

  it('read in both themes: the outline and the fill against the card at 3:1 or more', () => {
    for (const at of [0, 1] as const) {
      expect(contrast(token('ink')[at], token('card')[at])).toBeGreaterThanOrEqual(3);
    }
  });

  it('keep their drawing in forced colours, in the system colours', () => {
    const forced = /@media \(forced-colors: active\) \{([\s\S]*?)\n\}/u.exec(WAVES)?.[1];
    if (forced === undefined) throw new LookTestError('no forced-colours block');
    const inside = (selector: string): string => {
      const match = new RegExp(`\\n\\s*${selector.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}\\s*\\{([^}]*)\\}`, 'u').exec(forced);
      if (match === null) throw new LookTestError(`no "${selector}" rule in forced colours`);
      return match[1]!;
    };
    const box = inside(BOXES);
    expect([declared(box, 'forced-color-adjust'), declared(box, 'border-color'), declared(box, 'background')]).toEqual(['none', 'CanvasText', 'Canvas']);
    expect(declared(inside('.plan-waves__tick-box:checked, .plan-waves__copy-box:checked'), 'background')).toBe('Highlight');
    expect(declared(inside('.plan-waves__tick-box::before, .plan-waves__copy-box::before'), 'background')).toBe('HighlightText');
  });
});
