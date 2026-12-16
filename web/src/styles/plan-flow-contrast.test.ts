import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * "How it works" (#693, review round 1): a lane's name is small capitals
 * (11 px), so it must read at 4.5:1 on its lane in both themes. Reads the
 * real CSS: the theme tokens, the lanes' fills and the names' fill, the app
 * lane's see-through band laid over the diagram's card.
 */

const TOKENS = readFileSync(new URL('./tokens.css', import.meta.url), 'utf8');
const FLOW = readFileSync(new URL('./plan-flow.css', import.meta.url), 'utf8');

class ContrastTestError extends Error {
  override readonly name = 'ContrastTestError';
}

function block(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const match = new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`, 'u').exec(css);
  if (match === null) throw new ContrastTestError(`no "${selector}" rule`);
  return match[1]!;
}

/** A property's value in a rule's body; the later declaration wins, as in the page. */
function value(body: string, property: string, where: string): string {
  const all = [...body.matchAll(new RegExp(`(?:^|[;\\s])${property}\\s*:\\s*([^;]+);`, 'gu'))];
  if (all.length === 0) throw new ContrastTestError(`${where}: no ${property}`);
  return all.at(-1)![1]!.trim();
}

type Rgba = readonly [number, number, number, number];

function colour(value: string, tokens: (name: string) => string): Rgba {
  const token = /^var\(--([\w-]+)\)$/u.exec(value);
  if (token !== null) return colour(tokens(token[1]!), tokens);
  const hex = /^#([0-9a-f]{6})$/iu.exec(value);
  if (hex !== null) return [0, 2, 4].map((at) => parseInt(hex[1]!.slice(at, at + 2), 16)).concat(1) as unknown as Rgba;
  const rgba = /^rgba?\(([^)]+)\)$/u.exec(value);
  if (rgba !== null) {
    const [r, g, b, a] = rgba[1]!.split(',').map((part) => Number(part.trim()));
    return [r!, g!, b!, a ?? 1];
  }
  throw new ContrastTestError(`"${value}" is not a colour this test reads`);
}

const over = ([r, g, b, a]: Rgba, [br, bg, bb]: Rgba): Rgba => [r * a + br * (1 - a), g * a + bg * (1 - a), b * a + bb * (1 - a), 1];

function luminance([r, g, b]: Rgba): number {
  const linear = (c: number): number => (c / 255 <= 0.03928 ? c / 255 / 12.92 : ((c / 255 + 0.055) / 1.055) ** 2.4);
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

function contrast(a: Rgba, b: Rgba): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light! + 0.05) / (dark! + 0.05);
}

describe('the lane names', () => {
  it('read at 4.5:1 or more on every lane, light and dark', () => {
    const themes = [
      { theme: 'light', tokens: block(TOKENS, ':root'), flow: block(FLOW, '.plan-flow'), name: block(FLOW, '.plan-flow__lane-name') },
      { theme: 'dark', tokens: `${block(TOKENS, ':root')};${block(TOKENS, '.dark')}`, flow: `${block(FLOW, '.plan-flow')};${block(FLOW, '.dark .plan-flow')}`, name: `${block(FLOW, '.plan-flow__lane-name')};${FLOW.includes('.dark .plan-flow__lane-name') ? block(FLOW, '.dark .plan-flow__lane-name') : ''}` },
    ];
    for (const { theme, tokens, flow, name } of themes) {
      const token = (id: string): string => value(id.startsWith('pf-') ? flow : tokens, `--${id}`, theme);
      const ink = colour(value(name, 'fill', theme), token);
      const card = colour('var(--card)', token);
      const lanes = {
        person: colour(value(block(FLOW, '.plan-flow__lane-bg'), 'fill', theme), token),
        app: over(colour('var(--pf-lane-app)', token), card),
      };
      for (const [lane, fill] of Object.entries(lanes)) {
        expect(Math.round(contrast(ink, over(fill, card)) * 100) / 100, `${theme}, the ${lane} lane`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});
