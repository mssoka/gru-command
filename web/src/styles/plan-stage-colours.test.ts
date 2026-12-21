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

/** The text on each tone: dark ink on the state colours in both themes,
 * page ink on the quiet fill, muted on the dashed outline. */
const INK: Readonly<Record<PlanStepTone, string>> = {
  done: 'var(--on-state)',
  work: 'var(--on-state)',
  alert: 'var(--on-state)',
  quiet: 'var(--ink)',
  dash: 'var(--muted)',
};

/** Every rule of a sheet: its selectors and its declarations. */
function rules(css: string): readonly { readonly selectors: readonly string[]; readonly body: string }[] {
  return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/gu)].map((match) => ({
    selectors: match[1]!.split(',').map((entry) => entry.trim()),
    body: match[2]!,
  }));
}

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

  it('gives every tone readable text, the same on the band and in the strip', () => {
    for (const [tone, ink] of Object.entries(INK)) {
      expect(declared(COMPONENTS_CSS, `.board-plan__stage[data-tone='${tone}']`, 'color'), `band ${tone}`).toBe(ink);
      expect(declared(PLAN_ROOM_CSS, `.plan-stage__chip[data-tone='${tone}']`, 'color'), `strip ${tone}`).toBe(ink);
    }
  });

  it("colours a chip by its tone alone: no rule keyed by a step's state paints a chip", () => {
    const paints = /(?:^|;)\s*(?:background|background-color|color|border-color)\s*:/u;
    const byState = [
      ...rules(COMPONENTS_CSS).filter((rule) => rule.selectors.some((selector) => selector.includes('board-plan__stage') && selector.includes('data-state'))),
      ...rules(PLAN_ROOM_CSS).filter((rule) => rule.selectors.some((selector) => selector.includes('plan-stage__chip') && selector.includes('data-state'))),
    ];
    expect(byState.filter((rule) => paints.test(rule.body)).map((rule) => rule.selectors.join(', '))).toEqual([]);
  });

  it("draws the strip's dot for each state: passed green, the stage and what moves beside it yellow, ahead empty, an archived plan's held steps quiet", () => {
    const dot = (state: string): string | null => declared(PLAN_ROOM_CSS, `.plan-stage__step[data-state='${state}'] .plan-stage__dot`, 'background');
    expect(declared(PLAN_ROOM_CSS, '.plan-stage__dot', 'background')).toBe('var(--card)');
    expect(dot('done')).toBe('var(--done)');
    expect(dot('now')).toBe('var(--work)');
    expect(dot('going')).toBe('var(--work)');
    expect(dot('next')).toBeNull();
    expect(dot('held')).toBe('var(--soft)');
    // Each state the table can give has its dot.
    const states = new Set(
      [true, false].flatMap((planning) =>
        [
          { shape: null, openQuestions: 0, blueprintRevision: 0 },
          { shape: 'drafting', openQuestions: 2, blueprintRevision: 1 },
          { shape: 'agreed', openQuestions: 0, blueprintRevision: 1 },
        ].flatMap((facts) => planStepTable({ ...(facts as { shape: 'drafting' | 'agreed' | null; openQuestions: number; blueprintRevision: number }), planning }).map((step) => step.state)),
      ),
    );
    expect([...states].sort()).toEqual(['done', 'going', 'held', 'next', 'now']);
  });

  it('sets a name stored with nothing visible apart: italic and muted', () => {
    expect(declared(COMPONENTS_CSS, '.board-plan__name--unnamed', 'font-style')).toBe('italic');
    expect(declared(COMPONENTS_CSS, '.board-plan__name--unnamed', 'color')).toBe('var(--muted)');
  });

  it("draws FOR YOU's build plan row green, one step from the owner as a pull request ready to merge is; a plan's questions coral", () => {
    expect(declared(COMPONENTS_CSS, '.board-owner__row--plan-build .board-owner__plan-strip', 'background')).toBe('var(--done)');
    // A draft to agree (#808 A3) is shown as the build plan to approve is.
    expect(declared(COMPONENTS_CSS, '.board-owner__row--plan-agree .board-owner__plan-strip', 'background')).toBe('var(--done)');
    expect(declared(COMPONENTS_CSS, '.board-owner__plan-strip', 'background')).toBe('var(--alert)');
  });

  it("keeps the band's screen-reader words off the screen", () => {
    expect(declared(COMPONENTS_CSS, '.board-plan__sr', 'position')).toBe('absolute');
    expect(declared(COMPONENTS_CSS, '.board-plan__sr', 'width')).toBe('1px');
    expect(declared(COMPONENTS_CSS, '.board-plan__sr', 'height')).toBe('1px');
    expect(declared(COMPONENTS_CSS, '.board-plan__sr', 'overflow')).toBe('hidden');
    expect(declared(COMPONENTS_CSS, '.board-plan__sr', 'clip-path')).toBe('inset(50%)');
  });
});
