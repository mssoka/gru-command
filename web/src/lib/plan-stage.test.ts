import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { planIdFromPath } from '../ui/plan-room.js';
import type { BuildSummary } from '../../../src/plans/build-status-types.js';
import {
  buildReadyWords,
  deckAsked,
  planDisplayName,
  planNameInText,
  planRoomHref,
  planStage,
  planStepTable,
  plansBand,
  plansBandShown,
  PLANS_BAND_SIZE,
  questionCount,
  UNNAMED_PLAN,
} from './plan-stage.js';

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

  it('reads each step in the order the owner meets them, with words that claim no more than GC knows', () => {
    const table = (facts: { shape: 'drafting' | 'agreed' | null; openQuestions: number; blueprintRevision: number; planning?: boolean }): string[] =>
      planStepTable({ planning: true, ...facts }).map((step) => `${step.label}:${step.state}:${step.tone}:${step.word}`);
    expect(table({ shape: null, openQuestions: 0, blueprintRevision: 0 })).toEqual([
      'Shape:now:dash:not started', 'Decide:next:dash:none waiting', 'Build plan:next:dash:not yet',
    ]);
    expect(table({ shape: 'drafting', openQuestions: 0, blueprintRevision: 2 })).toEqual([
      'Shape:now:work:drafting', 'Decide:next:dash:none waiting', 'Build plan:next:dash:not yet',
    ]);
    // Cards wait: Margo drafts on beside them; Shape is not claimed done.
    expect(table({ shape: 'drafting', openQuestions: 1, blueprintRevision: 2 })).toEqual([
      'Shape:going:work:drafting', 'Decide:now:alert:1 for you', 'Build plan:next:dash:not yet',
    ]);
    expect(table({ shape: null, openQuestions: 2, blueprintRevision: 0 })).toEqual([
      'Shape:next:dash:not started', 'Decide:now:alert:2 for you', 'Build plan:next:dash:not yet',
    ]);
    expect(table({ shape: 'agreed', openQuestions: 0, blueprintRevision: 4 })).toEqual([
      'Shape:done:done:agreed', 'Decide:done:done:none waiting', 'Build plan:now:work:next up',
    ]);
    // Exactly one step is the stage, and it is the stage planStage reads.
    const started = { total: 8, merged: 2, ready: 1, failed: 0, held: 0, started: true, unreadable: false };
    for (const facts of [
      { shape: 'drafting', openQuestions: 2, blueprintRevision: 5, build: started },
      { shape: 'agreed', openQuestions: 0, blueprintRevision: 5, build: started },
      { shape: 'agreed', openQuestions: 3, blueprintRevision: 5 },
      { shape: null, openQuestions: 0, blueprintRevision: 0 },
      { shape: 'drafting', openQuestions: 5, blueprintRevision: 1 },
      { shape: 'agreed', openQuestions: 0, blueprintRevision: 1 },
    ] as const) {
      const now = planStepTable({ ...facts, planning: true }).filter((step) => step.state === 'now');
      expect(now.map((step) => step.id)).toEqual([planStage(facts)]);
    }
  });

  it('counts the build once heists are handed over, and says the owner may approve it before (#693 phase 3)', () => {
    const table = (facts: { shape: 'drafting' | 'agreed' | null; openQuestions: number; build: BuildSummary | null }): string =>
      planStepTable({ planning: true, blueprintRevision: 3, ...facts }).map((step) => `${step.label}:${step.state}:${step.tone}:${step.word}`).at(-1)!;
    const summary = (more: Partial<BuildSummary>): BuildSummary => ({ total: 8, merged: 0, ready: 0, failed: 0, held: 0, started: true, unreadable: false, ...more });
    expect(table({ shape: 'agreed', openQuestions: 0, build: summary({ merged: 2 }) })).toBe('Build plan:now:work:2 of 8 merged');
    expect(table({ shape: 'agreed', openQuestions: 0, build: summary({ merged: 8 }) })).toBe('Build plan:done:done:all 8 merged');
    // Margo drafts a change, or a card waits: the build goes on beside it.
    expect(table({ shape: 'drafting', openQuestions: 0, build: summary({ merged: 2 }) })).toBe('Build plan:going:work:2 of 8 merged');
    expect(table({ shape: 'agreed', openQuestions: 1, build: summary({ merged: 2 }) })).toBe('Build plan:going:work:2 of 8 merged');
    // Before any approval: ready for the owner once no card waits.
    expect(table({ shape: 'agreed', openQuestions: 0, build: summary({ started: false }) })).toBe('Build plan:now:work:ready for you');
    expect(table({ shape: 'agreed', openQuestions: 1, build: summary({ started: false }) })).toBe('Build plan:next:dash:next up');
    expect(table({ shape: 'agreed', openQuestions: 1, build: null })).toBe('Build plan:next:dash:next up');
    expect(table({ shape: 'agreed', openQuestions: 0, build: null })).toBe('Build plan:now:work:next up');
    expect(table({ shape: 'drafting', openQuestions: 0, build: summary({ started: false }) })).toBe('Build plan:next:dash:not yet');
    // A build GC can't read says so, wherever the plan stands.
    const unreadable = summary({ total: 0, started: false, unreadable: true });
    expect(table({ shape: 'agreed', openQuestions: 0, build: unreadable })).toBe('Build plan:now:dash:GC can\'t tell how it stands');
    expect(table({ shape: 'agreed', openQuestions: 1, build: unreadable })).toBe('Build plan:going:dash:GC can\'t tell how it stands');
    expect(buildReadyWords(unreadable)).toBeNull();
    expect(buildReadyWords(summary({ ready: 1 }))).toBe('1 ready for you to merge');
    expect(buildReadyWords(summary({ ready: 3 }))).toBe('3 ready for you to merge');
    expect([buildReadyWords(summary({})), buildReadyWords(null), buildReadyWords(undefined)]).toEqual([null, null, null]);
  });

  it('holds an archived plan where it was left: nothing current, nothing yellow, its open cards quiet', () => {
    const archived = (facts: { shape: 'drafting' | 'agreed' | null; openQuestions: number; blueprintRevision: number }): string[] =>
      planStepTable({ ...facts, planning: false }).map((step) => `${step.label}:${step.state}:${step.tone}:${step.word}`);
    // Never drawn.
    expect(archived({ shape: null, openQuestions: 0, blueprintRevision: 0 })).toEqual([
      'Shape:held:dash:not started', 'Decide:held:dash:none waiting', 'Build plan:held:dash:not yet',
    ]);
    expect(archived({ shape: null, openQuestions: 2, blueprintRevision: 0 })).toEqual([
      'Shape:held:dash:not started', 'Decide:held:quiet:2 left open', 'Build plan:held:dash:not yet',
    ]);
    // Drawn and never agreed: a document, or phase 1's Markdown.
    expect(archived({ shape: 'drafting', openQuestions: 0, blueprintRevision: 3 })).toEqual([
      'Shape:held:quiet:not agreed', 'Decide:held:dash:none waiting', 'Build plan:held:dash:not yet',
    ]);
    expect(archived({ shape: 'drafting', openQuestions: 1, blueprintRevision: 3 })).toEqual([
      'Shape:held:quiet:not agreed', 'Decide:held:quiet:1 left open', 'Build plan:held:dash:not yet',
    ]);
    expect(archived({ shape: null, openQuestions: 1, blueprintRevision: 1 })).toEqual([
      'Shape:held:quiet:not agreed', 'Decide:held:quiet:1 left open', 'Build plan:held:dash:not yet',
    ]);
    // Agreed, then archived.
    expect(archived({ shape: 'agreed', openQuestions: 0, blueprintRevision: 4 })).toEqual([
      'Shape:done:done:agreed', 'Decide:done:done:none waiting', 'Build plan:held:dash:not yet',
    ]);
    for (const facts of [
      { shape: null, openQuestions: 0, blueprintRevision: 0 },
      { shape: 'drafting', openQuestions: 2, blueprintRevision: 1 },
      { shape: 'agreed', openQuestions: 0, blueprintRevision: 2 },
    ] as const) {
      const steps = planStepTable({ ...facts, planning: false });
      expect(steps.filter((step) => step.state === 'now' || step.state === 'going' || step.tone === 'work' || step.tone === 'alert')).toEqual([]);
    }
  });

  it('says ready for you only when approvable says there is something to approve, and otherwise counts what merged', () => {
    const table = (build: Record<string, unknown> | undefined): string => {
      const step = planStepTable({ planning: true, shape: 'agreed', openQuestions: 0, blueprintRevision: 3, build } as never).find((item) => item.id === 'build')!;
      return `${step.state}:${step.tone}:${step.word}`;
    };
    const done = { total: 5, merged: 1, ready: 0, failed: 0, held: 0, started: true, unreadable: false };
    expect(table({ ...done, started: false, merged: 0, approvable: true })).toBe('now:work:ready for you');
    expect(table({ ...done, started: false, merged: 0, approvable: false })).toBe('now:work:next up');
    expect(table({ ...done, started: false, merged: 0 })).toBe('now:work:next up');
    // One answer: while the build goes, a new or changed heist to approve
    // says ready too; nothing to approve counts what merged.
    expect(table({ ...done, approvable: true })).toBe('now:work:ready for you');
    expect(table({ ...done, approvable: false })).toBe('now:work:1 of 5 merged');
    expect(table({ ...done, approvable: false, merged: 5 })).toBe('done:done:all 5 merged');
  });

  it('loads none of the board protocol at run time, so the Plan room page does not download the snapshot validator', () => {
    const source = readFileSync(new URL('./plan-stage.ts', import.meta.url), 'utf8');
    const imports = [...source.matchAll(/^import\s+(type\s+)?[^;]*?from\s+'([^']+)';/gmu)].map((match) => `${match[1] === undefined ? 'value' : 'type'}:${match[2]}`);
    expect(imports).toContain('type:./board-protocol.js');
    expect(imports.filter((entry) => entry.startsWith('value:') && entry.includes('board-protocol'))).toEqual([]);
  });

  it('shows the band for a plan, or to say the plans could not be read; never for none or an old server', () => {
    expect(plansBandShown([1])).toBe(true);
    expect(plansBandShown(null)).toBe(true);
    expect(plansBandShown([])).toBe(false);
    expect(plansBandShown(undefined)).toBe(false);
  });

  it('draws a name with nothing visible as words, capitalised only where it stands alone, and any other name as it is', () => {
    expect(planDisplayName('Pantry Pal')).toBe('Pantry Pal');
    expect(planDisplayName('é')).toBe('é');
    expect(planNameInText('Pantry Pal')).toBe('Pantry Pal');
    for (const blank of ['', '   ', '\u200b', '\u2060', '\u0301', '\u200d\u200b']) {
      expect(planDisplayName(blank)).toBe(UNNAMED_PLAN);
      expect(planNameInText(blank)).toBe('a plan with no name');
    }
    expect(UNNAMED_PLAN).toBe('A plan with no name');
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
