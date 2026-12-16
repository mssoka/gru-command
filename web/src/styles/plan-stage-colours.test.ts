/**
 * The colours that carry meaning on a plan's stages (#693 phase 2, board
 * look rulings): coral is a question for the owner, so the cards that wait
 * are coral on the PLANS band and in the Plan room's strip alike; yellow is
 * work in motion, green passed, dashed nothing yet. The band's screen-reader
 * words ("drafting", "4 for you") stay off the screen.
 *
 * This suite reads the real CSS, as the other style guards do, and the
 * stage table both surfaces draw.
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { planStepTable, type PlanStepTone } from '../lib/plan-stage.js';

/** A style sheet with its comments taken out, so a rule's selector is only
 * its selector. */
const sheet = (name: string): string => readFileSync(new URL(name, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//gu, '');
const COMPONENTS_CSS = sheet('./components.css');
const PLAN_ROOM_CSS = sheet('./plan-room.css');

/** The last value a rule for exactly `selector` gives `property`. */
function declared(css: string, selector: string, property: string): string | null {
  let value: string | null = null;
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/gu)) {
    if (!match[1]!.split(',').map((entry) => entry.trim()).includes(selector)) continue;
    const declaration = new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([^;]+);`, 'u').exec(match[2]!);
    if (declaration !== null) value = declaration[1]!.trim();
  }
  return value;
}

const MEANING: Readonly<Record<PlanStepTone, string>> = {
  done: 'var(--done)',
  work: 'var(--work)',
  alert: 'var(--alert)',
  quiet: 'var(--soft)',
  dash: 'transparent',
};

describe('plan stage colours', () => {
  it('draws the cards that wait as a question for the owner: coral', () => {
    const deciding = planStepTable({ shape: 'drafting', openQuestions: 2, blueprintRevision: 1, planning: true });
    expect(deciding.find((step) => step.id === 'decide')).toMatchObject({ state: 'now', tone: 'alert' });
    expect(declared(COMPONENTS_CSS, ".board-plan__stage[data-tone='alert']", 'background')).toBe('var(--alert)');
    expect(declared(PLAN_ROOM_CSS, ".plan-stage__chip[data-tone='alert']", 'background')).toBe('var(--alert)');
  });

  it('gives every tone the same colour on the band and in the strip', () => {
    for (const [tone, colour] of Object.entries(MEANING)) {
      expect(declared(COMPONENTS_CSS, `.board-plan__stage[data-tone='${tone}']`, 'background'), `band ${tone}`).toBe(colour);
      expect(declared(PLAN_ROOM_CSS, `.plan-stage__chip[data-tone='${tone}']`, 'background'), `strip ${tone}`).toBe(colour);
    }
    expect(declared(COMPONENTS_CSS, ".board-plan__stage[data-tone='dash']", 'border-style')).toBe('dashed');
    expect(declared(PLAN_ROOM_CSS, ".plan-stage__chip[data-tone='dash']", 'border-style')).toBe('dashed');
  });

  it("keeps the band's screen-reader words off the screen", () => {
    expect(declared(COMPONENTS_CSS, '.board-plan__sr', 'position')).toBe('absolute');
    expect(declared(COMPONENTS_CSS, '.board-plan__sr', 'width')).toBe('1px');
    expect(declared(COMPONENTS_CSS, '.board-plan__sr', 'height')).toBe('1px');
    expect(declared(COMPONENTS_CSS, '.board-plan__sr', 'overflow')).toBe('hidden');
    expect(declared(COMPONENTS_CSS, '.board-plan__sr', 'clip-path')).toBe('inset(50%)');
  });
});
