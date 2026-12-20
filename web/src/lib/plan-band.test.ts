import { describe, expect, it } from 'vitest';
import type { BuildSummary } from '../../../src/plans/build-status-types.js';
import type { PlanBoardView } from './board-protocol.js';
import {
  PLAN_GROUP_LABELS,
  PLAN_GROUP_ORDER,
  PLANS_BAND_SIZE,
  planBand,
  planBuilt,
  planGroup,
  plansBandList,
  plansColdWords,
  plansCountWords,
  plansFoldedReason,
  plansListed,
  planWaitsOnOwner,
} from './plan-band.js';

/** A plan's band (owner 2026-12-20): BUILD's names and meanings, read from
 * what the board knows of the plan; a done plan sinks to Settled, then
 * Cold, by itself, and comes back when it changes. */

/** Local times, so the day boundary is the machine's own, as BUILD's. */
const at = (day: number, hour: number, minute = 0): string => new Date(2026, 11, day, hour, minute).toISOString();
const NOW = new Date(2026, 11, 20, 15, 0).getTime();

const built = (overrides: Partial<BuildSummary> = {}): BuildSummary => ({
  total: 5, merged: 5, ready: 0, failed: 0, held: 0, started: true, unreadable: false, approvable: false, doneAt: at(20, 9), ...overrides,
});

function plan(id: string, overrides: Partial<PlanBoardView> = {}): PlanBoardView {
  return {
    id, name: `Plan ${id}`, blueprintRevision: 4, shape: 'agreed', openQuestions: 0, oldestWaitingAt: null, updatedAt: at(20, 8),
    build: built(), ...overrides,
  };
}

describe('a plan\'s band', () => {
  it('is Settled when every heist merged today, Cold when the last merged before today, by the local day', () => {
    expect(planBuilt(plan('today'))).toBe(true);
    expect(planBand(plan('today'), { now: NOW })).toBe('settled');
    expect(planBand(plan('yesterday', { build: built({ doneAt: at(19, 23, 59) }) }), { now: NOW })).toBe('cold');
    expect(planBand(plan('last-week', { build: built({ doneAt: at(13, 12) }) }), { now: NOW })).toBe('cold');
    // Just after midnight it is a new day: what was done before it is cold.
    expect(planBand(plan('just-before', { build: built({ doneAt: at(20, 0, 0) }) }), { now: new Date(2026, 11, 20, 0, 1).getTime() })).toBe('settled');
    expect(planBand(plan('just-before', { build: built({ doneAt: at(19, 23, 59) }) }), { now: new Date(2026, 11, 20, 0, 1).getTime() })).toBe('cold');
    // A time ahead of the clock is not before today.
    expect(planBand(plan('ahead', { build: built({ doneAt: at(21, 9) }) }), { now: NOW })).toBe('settled');
  });

  it('reads Settled, never Cold, when the server gives no time it was done (an older one)', () => {
    const { doneAt: _dropped, ...older } = built();
    expect(planBand(plan('older', { build: older, updatedAt: at(1, 8) }), { now: NOW })).toBe('settled');
  });

  it('is in flight while not done: Margo drafts, the build is part merged, no build plan yet, or none was drawn', () => {
    expect(planBand(plan('drafting', { shape: 'drafting' }), { now: NOW })).toBe('in-flight');
    expect(planBand(plan('part', { build: built({ merged: 3, doneAt: undefined }) }), { now: NOW })).toBe('in-flight');
    expect(planBand(plan('no-build', { build: null }), { now: NOW })).toBe('in-flight');
    expect(planBand(plan('old-server', { build: undefined }), { now: NOW })).toBe('in-flight');
    expect(planBand(plan('fresh', { blueprintRevision: 0, shape: null, build: null }), { now: NOW })).toBe('in-flight');
    expect(planBand(plan('phase-one', { shape: null, build: null }), { now: NOW })).toBe('in-flight');
    // A build with no heists is not done.
    expect(planBand(plan('empty', { build: built({ total: 0, merged: 0, doneAt: undefined }) }), { now: NOW })).toBe('in-flight');
  });

  it('is never done while GC can\'t read the build', () => {
    const unreadable = plan('unreadable', { build: { total: 0, merged: 0, ready: 0, failed: 0, held: 0, started: false, unreadable: true } });
    expect(planBuilt(unreadable)).toBe(false);
    expect(planBand(unreadable, { now: NOW })).toBe('in-flight');
  });

  it('needs you while anything of it waits on you, by FOR YOU\'s own readings: cards, the build plan, a pull request, a heist stopped or held', () => {
    const cases: readonly [string, PlanBoardView, number][] = [
      ['cards', plan('cards', { shape: 'drafting', openQuestions: 2, oldestWaitingAt: at(20, 7), build: null }), 0],
      ['build plan', plan('approve', { build: built({ merged: 0, started: false, approvable: true, doneAt: undefined }) }), 0],
      ['ready to merge', plan('ready', { build: built({ merged: 4, ready: 1, doneAt: undefined }) }), 0],
      ['stopped', plan('stopped', { build: built({ merged: 4, failed: 1, doneAt: undefined }) }), 0],
      ['held', plan('held', { build: built({ merged: 4, held: 1, doneAt: undefined }) }), 0],
      ['repository', plan('repo', { build: built({ merged: 0, started: false, doneAt: undefined }), repoFailure: { name: 'pantry', words: 'GitHub refused it.', failedAt: at(20, 7) } }), 0],
      ['conflict', plan('conflict', { conflicts: [{ key: 'conflict-r3', part: 'requirement-R3', label: 'R3', askedAt: at(20, 7) }] }), 0],
      // A FOR YOU row of its own (a pull request card, say) the summary
      // does not count yet.
      ['FOR YOU', plan('for-you'), 1],
    ];
    for (const [what, facts, forYou] of cases) {
      expect(planWaitsOnOwner(facts, forYou), what).toBe(true);
      expect(planBand(facts, { now: NOW, forYou }), what).toBe('needs-you');
    }
    expect(planWaitsOnOwner(plan('done'))).toBe(false);
  });

  it('comes back from Settled or Cold when it changes, with nothing stored: a new draft, a card, something to approve, a new heist', () => {
    const cold = plan('cold', { build: built({ doneAt: at(10, 9) }) });
    expect(planBand(cold, { now: NOW })).toBe('cold');
    expect(planBand({ ...cold, blueprintRevision: 5, shape: 'drafting' }, { now: NOW })).toBe('in-flight');
    expect(planBand({ ...cold, shape: 'drafting', openQuestions: 1, oldestWaitingAt: at(20, 14) }, { now: NOW })).toBe('needs-you');
    expect(planBand({ ...cold, build: built({ doneAt: at(10, 9), approvable: true }) }, { now: NOW })).toBe('needs-you');
    expect(planBand({ ...cold, build: built({ total: 6, doneAt: undefined }) }, { now: NOW })).toBe('in-flight');
    // Merged again today: Settled, from today's time.
    expect(planBand({ ...cold, build: built({ total: 6, merged: 6, doneAt: at(20, 14) }) }, { now: NOW })).toBe('settled');
  });

  it('groups the picker in BUILD\'s order with plain labels, archived plans last whatever they hold', () => {
    expect(PLAN_GROUP_ORDER.map((group) => PLAN_GROUP_LABELS[group])).toEqual(['Needs you', 'In progress', 'Settled', 'Cold', 'Archived']);
    expect(planGroup({ ...plan('built'), status: 'planning' }, { now: NOW })).toBe('settled');
    expect(planGroup({ ...plan('built'), status: 'archived' }, { now: NOW })).toBe('archived');
    // An archived plan takes no answers: its cards left open are not for you.
    expect(planGroup({ ...plan('left', { shape: 'drafting', openQuestions: 1, oldestWaitingAt: at(2, 9), build: null }), status: 'archived' }, { now: NOW, forYou: 1 })).toBe('archived');
    expect(planGroup({ ...plan('waits', { shape: 'drafting', openQuestions: 1, oldestWaitingAt: at(2, 9), build: null }), status: 'planning' }, { now: NOW })).toBe('needs-you');
  });
});

describe('the PLANS band\'s list', () => {
  const going = (id: string, updatedAt: string): PlanBoardView => plan(id, { shape: 'drafting', build: null, updatedAt });
  const waiting = (id: string, since: string): PlanBoardView => plan(id, { shape: 'drafting', build: null, openQuestions: 1, oldestWaitingAt: since, updatedAt: since });
  const done = (id: string, doneAt: string): PlanBoardView => plan(id, { build: built({ doneAt }) });

  it('lists what waits on you, then in flight, then settled today; cold plans are counted behind All plans, never drawn', () => {
    const plans = [
      done('settled-early', at(20, 8)),
      going('going-old', at(18, 9)),
      done('cold-1', at(19, 9)),
      waiting('wait-long', at(19, 7)),
      done('settled-late', at(20, 11)),
      going('going-new', at(20, 12)),
      done('cold-2', at(1, 9)),
      waiting('wait-short', at(20, 6)),
    ];
    const list = plansBandList(plans, { now: NOW, size: 10 });
    expect(list.state).toBe('listed');
    expect(list.shown.map((entry) => `${entry.band}:${entry.plan.id}`)).toEqual([
      'needs-you:wait-short', 'needs-you:wait-long', 'in-flight:going-new', 'in-flight:going-old', 'settled:settled-late', 'settled:settled-early',
    ]);
    expect([list.more, list.cold, list.inMotion, list.settled]).toEqual([0, 2, 4, 2]);
    expect(plansCountWords(list)).toBe('4 in motion · 2 settled today');
    expect(plansListed(list)).toBe(6);
    expect(plansColdWords(list.cold)).toBe('+2 cold');
    // Sorting never touches the list it was given.
    expect(plans[0]?.id).toBe('settled-early');
  });

  it('shows five; every plan that waits on you is shown, the rest fill the band and wait behind All plans', () => {
    expect(PLANS_BAND_SIZE).toBe(5);
    const quiet = ['a', 'b', 'c', 'd', 'e', 'f'].map((id, index) => going(`going-${id}`, at(20, 12 - index)));
    const capped = plansBandList([...quiet, done('settled', at(20, 9))], { now: NOW });
    expect(capped.shown.map((entry) => entry.plan.id)).toEqual(['going-a', 'going-b', 'going-c', 'going-d', 'going-e']);
    expect([capped.more, capped.inMotion, capped.settled]).toEqual([2, 6, 1]);
    // Six that wait on you: all six show, past the band's size.
    const owed = ['a', 'b', 'c', 'd', 'e', 'f'].map((id, index) => waiting(`wait-${id}`, at(20, 12 - index)));
    const all = plansBandList([...quiet, ...owed], { now: NOW });
    expect(all.shown.map((entry) => entry.plan.id)).toEqual(['wait-a', 'wait-b', 'wait-c', 'wait-d', 'wait-e', 'wait-f']);
    expect(all.more).toBe(6);
    // FOR YOU's count for a plan puts it first, as any wait does.
    const forYou = plansBandList([...quiet], { now: NOW, forYou: new Map([['going-f', 1]]) });
    expect(forYou.shown[0]?.band).toBe('needs-you');
    expect(forYou.shown[0]?.plan.id).toBe('going-f');
  });

  it('folds with nothing in motion and nothing settled today, saying what is true; says when the plans could not be read; is absent from an older server', () => {
    const cold = plansBandList([done('one', at(19, 9)), done('two', at(2, 9))], { now: NOW });
    expect([cold.state, cold.shown.length, cold.cold, plansListed(cold)]).toEqual(['folded', 0, 2, 0]);
    expect(plansFoldedReason(cold.cold)).toBe('nothing in motion · 2 cold · All plans');
    const none = plansBandList([], { now: NOW });
    expect([none.state, none.cold]).toEqual(['folded', 0]);
    expect(plansFoldedReason(none.cold)).toBe('no open plans · All plans');
    expect(plansBandList(null).state).toBe('unreadable');
    expect(plansBandList(undefined).state).toBe('absent');
    // One settled today is enough for the band.
    const settled = plansBandList([done('one', at(20, 9)), done('two', at(2, 9))], { now: NOW });
    expect([settled.state, plansCountWords(settled), plansColdWords(settled.cold)]).toEqual(['listed', '1 settled today', '+1 cold']);
    expect(plansColdWords(0)).toBeNull();
  });
});
