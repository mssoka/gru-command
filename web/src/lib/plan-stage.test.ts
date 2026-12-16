import { describe, expect, it } from 'vitest';
import { planIdFromPath } from '../ui/plan-room.js';
import { deckAsked, planRoomHref, planStage, planStageSteps, plansBand, PLANS_BAND_SIZE, questionCount } from './plan-stage.js';

/** Where a plan stands (#693 phase 2): one rule for the PLANS band, FOR
 * YOU's plan row and the Plan room's strip. */

const plan = (id: string, more: { openQuestions?: number; oldestWaitingAt?: string | null; updatedAt?: string; shape?: 'drafting' | 'agreed' | null } = {}) => ({
  id,
  shape: more.shape ?? ('drafting' as const),
  openQuestions: more.openQuestions ?? 0,
  oldestWaitingAt: more.oldestWaitingAt ?? null,
  updatedAt: more.updatedAt ?? '2026-12-16T10:00:00.000Z',
});

describe('plan stage', () => {
  it('is Shape while she drafts with no card waiting, Decide while a card waits, and Build plan once agreed; a phase-1 plan is Shape or Decide', () => {
    expect(planStage({ shape: 'drafting', openQuestions: 0 })).toBe('shape');
    expect(planStage({ shape: null, openQuestions: 0 })).toBe('shape');
    expect(planStage({ shape: 'drafting', openQuestions: 3 })).toBe('decide');
    expect(planStage({ shape: null, openQuestions: 1 })).toBe('decide');
    expect(planStage({ shape: 'agreed', openQuestions: 0 })).toBe('build');
  });

  it('marks the steps before the stage done, the stage now and the rest next, in the order the owner meets them', () => {
    const states = (stage: 'shape' | 'decide' | 'build'): string[] => planStageSteps(stage).map((step) => `${step.label}:${step.state}`);
    expect(states('shape')).toEqual(['Shape:now', 'Decide:next', 'Build plan:next']);
    expect(states('decide')).toEqual(['Shape:done', 'Decide:now', 'Build plan:next']);
    expect(states('build')).toEqual(['Shape:done', 'Decide:done', 'Build plan:now']);
  });

  it('opens a plan, or its deck, at an address the Plan room reads back as that plan', () => {
    for (const id of ['plan-0123456789ab', 'a b/c?d', 'ü']) {
      const href = planRoomHref(id);
      const deck = planRoomHref(id, true);
      const url = new URL(deck, 'http://localhost');
      expect(planIdFromPath(new URL(href, 'http://localhost').pathname)).toBe(id);
      expect(planIdFromPath(url.pathname)).toBe(id);
      expect(deckAsked(url.search)).toBe(true);
      expect(deckAsked(new URL(href, 'http://localhost').search)).toBe(false);
    }
    expect(planRoomHref('plan-1', true)).toBe('/plan/plan-1?deck=1');
    expect(deckAsked('?deck=0')).toBe(false);
    expect(deckAsked('?other=1&deck=1')).toBe(true);
    expect(deckAsked('')).toBe(false);
  });

  it('counts questions in plain words', () => {
    expect(questionCount(1)).toBe('1 question');
    expect(questionCount(4)).toBe('4 questions');
  });

  it('shows five plans, those waiting on the owner first in FOR YOU\'s order, then the newest change; the rest sit behind "All plans"', () => {
    const plans = [
      plan('quiet-old', { updatedAt: '2026-12-16T08:00:00.000Z' }),
      plan('quiet-new', { updatedAt: '2026-12-16T11:00:00.000Z', shape: 'agreed' }),
      plan('wait-long', { openQuestions: 2, oldestWaitingAt: '2026-12-16T07:00:00.000Z', updatedAt: '2026-12-16T07:00:00.000Z' }),
      plan('wait-short', { openQuestions: 1, oldestWaitingAt: '2026-12-16T09:30:00.000Z', updatedAt: '2026-12-16T09:30:00.000Z' }),
      plan('quiet-mid', { updatedAt: '2026-12-16T10:00:00.000Z' }),
      plan('quiet-tie-b', { updatedAt: '2026-12-16T09:00:00.000Z' }),
      plan('quiet-tie-a', { updatedAt: '2026-12-16T09:00:00.000Z' }),
    ];
    const band = plansBand(plans);
    expect(PLANS_BAND_SIZE).toBe(5);
    expect(band.shown.map((shown) => shown.id)).toEqual(['wait-short', 'wait-long', 'quiet-new', 'quiet-mid', 'quiet-tie-a']);
    expect(band.more).toBe(2);
    // Sorting never touches the list it was given.
    expect(plans[0]?.id).toBe('quiet-old');
    expect(plansBand(plans.slice(0, 3))).toEqual({ shown: [plans[2], plans[1], plans[0]], more: 0 });
    expect(plansBand([])).toEqual({ shown: [], more: 0 });
  });
});
