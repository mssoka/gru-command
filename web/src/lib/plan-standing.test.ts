import { describe, expect, it } from 'vitest';
import type { BuildSummary, HeistState } from '../../../src/plans/build-status-types.js';
import { PLANNER_NAME } from './plan-deck.js';
import {
  allMergedOffer,
  buildingWords,
  foldsByItself,
  planStanding,
  standingFoldKey,
  standingWords,
  type PlanStandingFacts,
  type PlanStandingView,
} from './plan-standing.js';
import { planStepTable } from './plan-stage.js';

/** Where an approved plan stands (owner 2026-12-20): one rule for the band
 * at the top of the Blueprint, the fold, and the strip's Build plan step. */

const summary = (more: Partial<BuildSummary> = {}): BuildSummary => ({
  total: 5, merged: 0, ready: 0, failed: 0, held: 0, started: true, unreadable: false, ...more,
});

/** Version 3 agreed and approved, five heists in `states` (queued otherwise). */
const facts = (states: readonly HeistState[] = [], more: Partial<PlanStandingFacts> = {}): PlanStandingFacts => {
  const heists = Array.from({ length: 5 }, (_, at) => ({ state: states[at] ?? 'queued' }));
  const count = (state: HeistState): number => heists.filter((heist) => heist.state === state).length;
  return {
    planning: true,
    blueprintRevision: 3,
    shape: 'agreed',
    build: summary({ merged: count('merged'), ready: count('ready-to-merge'), failed: count('failed'), held: count('held') }),
    heists,
    approvals: [{ revision: 3 }],
    ...more,
  };
};

const approvedView: PlanStandingView = { standing: 'approved', moreToApprove: false, changing: false, toAgree: false, approvedVersion: 3 };

describe('where an approved plan stands', () => {
  it('is open while nothing is handed over, GC can\'t read the build, there is none, or the plan is archived', () => {
    const open = { standing: 'open', moreToApprove: false, changing: false, toAgree: false, approvedVersion: null };
    expect(planStanding(facts([], { build: summary({ started: false, approvable: true }), heists: Array.from({ length: 5 }, () => ({ state: 'planned' as const })), approvals: [] }))).toEqual(open);
    expect(planStanding(facts(['working'], { build: summary({ unreadable: true }) }))).toEqual(open);
    expect(planStanding(facts([], { build: null }))).toEqual(open);
    expect(planStanding(facts(['merged', 'merged', 'merged', 'merged', 'merged'], { planning: false }))).toEqual(open);
  });

  it('is approved while every handed-over heist waits for others or for a minion', () => {
    expect(planStanding(facts())).toEqual(approvedView);
    expect(planStanding(facts(['queued', 'queued', 'waiting', 'waiting', 'waiting'])).standing).toBe('approved');
    // A heist not handed over (planned) does not count as begun.
    expect(planStanding(facts(['queued', 'queued', 'planned', 'planned', 'planned'])).standing).toBe('approved');
  });

  it('is building once a handed-over heist has begun, stopped or is held, and not every heist is merged', () => {
    const begun: readonly HeistState[] = ['working', 'with-perkins', 'ready-to-merge', 'merging', 'merged', 'failed', 'held'];
    for (const state of begun) expect(planStanding(facts([state])).standing, state).toBe('building');
    expect(planStanding(facts(['merged', 'merged', 'merged', 'merged', 'working'])).standing).toBe('building');
  });

  it('is built once every heist of the newest version is merged', () => {
    expect(planStanding(facts(['merged', 'merged', 'merged', 'merged', 'merged']))).toEqual({ ...approvedView, standing: 'built' });
  });

  it('has more to approve when GC says Approve offers heists after a first approval', () => {
    expect(planStanding(facts(['working'], { build: summary({ approvable: true }) }))).toMatchObject({ standing: 'building', moreToApprove: true });
    expect(planStanding(facts(['working'], { build: summary({ approvable: false }) })).moreToApprove).toBe(false);
  });

  it('is changing while the newest version is newer than the newest approval\'s and not agreed', () => {
    expect(planStanding(facts(['working'], { blueprintRevision: 4, shape: 'drafting' }))).toMatchObject({ standing: 'building', changing: true, approvedVersion: 3 });
    expect(planStanding(facts([], { blueprintRevision: 4, shape: null })).changing).toBe(true);
    // Agreed again: no longer a draft (Approve says what waits).
    expect(planStanding(facts([], { blueprintRevision: 4, shape: 'agreed' })).changing).toBe(false);
    // The newest approval is of the newest version.
    expect(planStanding(facts([], { blueprintRevision: 4, shape: 'drafting', approvals: [{ revision: 3 }, { revision: 4 }] }))).toMatchObject({ changing: false, approvedVersion: 4 });
  });

  it('folds the walk by itself only when approved with nothing to approve and nothing being drafted; the owner\'s choice holds until that changes', () => {
    expect([foldsByItself(approvedView), foldsByItself({ ...approvedView, standing: 'building' }), foldsByItself({ ...approvedView, standing: 'built' })]).toEqual([true, true, true]);
    expect([foldsByItself({ ...approvedView, standing: 'open' }), foldsByItself({ ...approvedView, moreToApprove: true }), foldsByItself({ ...approvedView, changing: true })]).toEqual([false, false, false]);
    // Heists moving on keep the key; a new draft or a new approval changes it.
    expect(standingFoldKey(approvedView, 3)).toBe('3:3::');
    expect(standingFoldKey({ ...approvedView, standing: 'built' }, 3)).toBe('3:3::');
    expect(standingFoldKey({ ...approvedView, changing: true }, 4)).toBe('3:4::changing');
    expect(standingFoldKey({ ...approvedView, moreToApprove: true }, 3)).toBe('3:3:more:');
    expect(standingFoldKey({ ...approvedView, approvedVersion: 4 }, 4)).toBe('4:4::');
  });

  it('agrees with the strip: the Build plan step counts what is merged whenever the band shows, drafting or not', () => {
    const cases: readonly [PlanStandingFacts, string][] = [
      [facts(), '0 of 5 merged'],
      [facts(['merged', 'working']), '1 of 5 merged'],
      [facts(['merged', 'working'], { blueprintRevision: 4, shape: 'drafting' }), '1 of 5 merged'],
      [facts(['merged', 'merged', 'merged', 'merged', 'merged']), 'all 5 merged'],
      [facts(['merged', 'merged', 'merged', 'merged', 'merged'], { blueprintRevision: 4, shape: 'drafting' }), 'all 5 merged'],
    ];
    for (const [input, word] of cases) {
      expect(planStanding(input).standing).not.toBe('open');
      const step = planStepTable({ shape: input.shape, openQuestions: 0, blueprintRevision: input.blueprintRevision, planning: true, build: input.build }).find((entry) => entry.id === 'build');
      expect(step?.word, word).toBe(word);
    }
  });
});

describe('the standing band\'s words', () => {
  const words = (view: PlanStandingView, more: { build?: BuildSummary; handedOver?: number; building?: readonly string[]; toApprove?: number; blueprintRevision?: number } = {}) => standingWords({
    view, build: more.build ?? summary(), handedOver: more.handedOver ?? 5, building: more.building ?? [], toApprove: more.toApprove ?? 0, blueprintRevision: more.blueprintRevision ?? 3,
  });

  it('says Plan approved, the version, and that nothing has started', () => {
    expect(words(approvedView)).toEqual({
      tone: 'done', headline: 'Plan approved', version: 'version 3', sentence: '5 heists are with the minions. Nothing has started yet.',
      done: false, approve: null, changing: null, toAgree: false, stopped: null,
    });
    expect(words(approvedView, { handedOver: 1 }).sentence).toBe('1 heist is with the minions. Nothing has started yet.');
  });

  it('says Being built in yellow with what is merged and who is building, and a coral count of what stopped or is held', () => {
    const building = { ...approvedView, standing: 'building' as const };
    expect(words(building, { build: summary({ merged: 2, failed: 1, held: 2 }), building: ['Shared list', 'Export'] })).toEqual({
      tone: 'work', headline: 'Being built', version: null, sentence: '2 of 5 merged. Minions are building Shared list and Export.',
      done: false, approve: null, changing: null, toAgree: false, stopped: '1 stopped, 2 held',
    });
    expect(words(building, { build: summary({ merged: 1 }) }).sentence).toBe('1 of 5 merged.');
  });

  it('says Built once every heist is merged: the plan is done and stays open to change (the header\'s Archive plan is the one Archive)', () => {
    const built = { ...approvedView, standing: 'built' as const };
    expect(words(built, { build: summary({ merged: 5 }) })).toMatchObject({
      tone: 'done', headline: 'Built', version: null, sentence: 'All 5 heists are merged, so the plan is done. It stays open: Change the plan reopens it.', done: true,
    });
    expect(words(built, { build: summary({ total: 1, merged: 1 }) }).sentence).toBe('Its one heist is merged, so the plan is done. It stays open: Change the plan reopens it.');
    // Never the words a done plan used to have: it leaves PLANS by itself.
    expect(words(built, { build: summary({ merged: 5 }) }).sentence).not.toContain('PLANS');
  });

  it('says Partly approved while part of the build plan is approved and nothing has started: one pair of sentences beside Go to Approve, nothing said twice', () => {
    const partly = { ...approvedView, moreToApprove: true };
    expect(words(partly, { handedOver: 3, toApprove: 2 })).toEqual({
      tone: 'done', headline: 'Partly approved', version: 'version 3', sentence: null, done: false,
      approve: '3 of 5 heists are with the minions; nothing has started yet. 2 wait for your approval.', changing: null, toAgree: false, stopped: null,
    });
    expect(words(partly, { handedOver: 1, toApprove: 4 }).approve).toBe('1 of 5 heists is with the minions; nothing has started yet. 4 wait for your approval.');
    expect(words(partly, { handedOver: 4, toApprove: 1 }).approve).toBe('4 of 5 heists are with the minions; nothing has started yet. 1 waits for your approval.');
    expect(words(partly, { handedOver: 5, toApprove: 0, blueprintRevision: 4 }).approve).toBe('5 of 5 heists are with the minions; nothing has started yet. Version 4 waits for your approval.');
  });

  it('keeps Being built with more to approve, and says how many heists wait for approval, or the version when GC offers none of them', () => {
    const more = { ...approvedView, standing: 'building' as const, moreToApprove: true };
    expect([words(more, { toApprove: 2 }).headline, words(more, { toApprove: 2 }).sentence]).toEqual(['Being built', '0 of 5 merged.']);
    expect(words(more, { toApprove: 2 }).approve).toBe('3 of 5 heists are approved. 2 wait for your approval.');
    expect(words(more, { toApprove: 4 }).approve).toBe('1 of 5 heists is approved. 4 wait for your approval.');
    expect(words(more, { toApprove: 1 }).approve).toBe('4 of 5 heists are approved. 1 waits for your approval.');
    expect(words(more, { toApprove: 0, blueprintRevision: 4 }).approve).toBe('Version 4 waits for your approval.');
  });

  it('says Margo is drafting the next version, and that the minions keep building (or what was built stays) without calling it done', () => {
    const changing = { ...approvedView, standing: 'building' as const, changing: true };
    expect(words(changing, { blueprintRevision: 4 }).changing).toBe(`${PLANNER_NAME} is drafting version 4. The minions keep building what you approved.`);
    const built = words({ ...changing, standing: 'built' }, { build: summary({ merged: 5 }), blueprintRevision: 4 });
    expect([built.headline, built.sentence, built.done, built.changing]).toEqual(['Built', 'All 5 heists are merged.', false, `${PLANNER_NAME} is drafting version 4. What you approved stays built.`]);
  });

  it('says a newer draft GC says can be agreed waits for the owner to agree it, not that Margo is drafting (#808)', () => {
    expect(planStanding(facts(['working'], { blueprintRevision: 4, shape: 'drafting', agreeable: true }))).toMatchObject({ changing: true, toAgree: true });
    expect(planStanding(facts(['working'], { blueprintRevision: 4, shape: 'drafting', agreeable: false })).toAgree).toBe(false);
    // Agreed, or no newer version: nothing to agree.
    expect(planStanding(facts(['working'], { blueprintRevision: 4, shape: 'agreed', agreeable: true })).toAgree).toBe(false);
    expect(planStanding(facts(['working'], { blueprintRevision: 3, shape: 'drafting', agreeable: true })).toAgree).toBe(false);
    const toAgree = { ...approvedView, standing: 'building' as const, changing: true, toAgree: true };
    expect([words(toAgree, { blueprintRevision: 4 }).changing, words(toAgree, { blueprintRevision: 4 }).toAgree])
      .toEqual(['Version 4 is a draft that waits for you to agree it. The minions keep building what you approved.', true]);
    expect(words({ ...toAgree, standing: 'built' }, { build: summary({ merged: 5 }), blueprintRevision: 4 }).changing)
      .toBe('Version 4 is a draft that waits for you to agree it. What you approved stays built.');
  });

  it('has no words for an open plan', () => {
    expect(() => words({ ...approvedView, standing: 'open' })).toThrow('standingWords: an open plan has no standing band');
  });

  it('names the heists a minion builds as the end card does, and offers the done words only once every heist is merged', () => {
    expect([buildingWords([]), buildingWords(['Shared list']), buildingWords(['A', 'B', 'C'])]).toEqual([null, 'A minion is building Shared list.', 'Minions are building A, B and C.']);
    expect([allMergedOffer(summary({ merged: 4 })), allMergedOffer(summary({ total: 0 })), allMergedOffer(summary({ merged: 5, unreadable: true })), allMergedOffer(null)]).toEqual([null, null, null, null]);
  });
});
