import { describe, expect, it } from 'vitest';
import type { BlueprintDocument, BuildPlan } from '../src/plans/blueprint-doc.js';
import { holdWords, type BuildHold } from '../src/plans/build-plan.js';
import {
  BuildRulesError,
  alreadyWords,
  approvalEffect,
  approvalWords,
  blockedTicks,
  boardPress,
  canApprove,
  firstTicks,
  heldHeists,
  heldRefusal,
  isBodyRefusal,
  queuedWords,
  readApproveBody,
  settleTicks,
  startedWords,
  tickHeist,
  tickKind,
  untickHeist,
  takeOutHeistId,
  versionChanges,
  type BoardViewFacts,
  type BuildFacts,
  type BuildHandover,
  type DroppedStanding,
  type HeistStanding,
  type HeldBy,
} from '../src/plans/build-rules.js';
import { droppedNewest } from '../src/plans/build-status-types.js';
import { PANTRY_AGREED, exampleDocument } from '../web/mock/plan-examples.js';

/**
 * The rules the approval route, the Plan page and its mock share (#693
 * phase 3, docs/PLAN-ROOM.md "Approving the build"), on Pantry Pal's build
 * plan: Shared list and Barcode scanning wait for nothing; Quick add waits
 * for both; Live updates for Shared list; Offline ticks for Live updates.
 */

const pantry = (): BlueprintDocument => exampleDocument(PANTRY_AGREED);
const plan = (): BuildPlan => pantry().build!;
const ALL = ['shared-list', 'barcode-scanning', 'quick-add', 'live-updates', 'offline-ticks'];
const keys = (set: Iterable<string>): readonly string[] => [...set].sort();

type Stand = Partial<HeistStanding> & { readonly handover: BuildHandover };

function factsOf(standing: Readonly<Record<string, Stand>> = {}, held: ReadonlyMap<string, HeldBy> = new Map(), dropped: readonly DroppedStanding[] = []): BuildFacts {
  return {
    build: plan(),
    standing: new Map(Object.entries(standing).map(([key, value]) => [key, { merged: false, moves: [], builtAs: null, hasBase: false, baseMerged: false, changes: [], unknown: false, ...value }])),
    dropped,
    held,
  };
}

/** Every heist handed over as it reads now, but those given. */
function handedOver(rest: Readonly<Record<string, Stand>> = {}): Readonly<Record<string, Stand>> {
  return { ...Object.fromEntries(ALL.map((key) => [key, { handover: 'handed-over' as const }])), ...rest };
}

describe('each heist\'s tick', () => {
  it('gives a heist a tick by how it stands: build it, its new version, make the change to started work, try it again; none when handed over as it reads now', () => {
    const facts = factsOf({ 'barcode-scanning': { handover: 'changed' }, 'quick-add': { handover: 'failed' }, 'live-updates': { handover: 'handed-over' }, 'offline-ticks': { handover: 'started', builtAs: 1 } });
    expect(ALL.map((key) => tickKind(facts, key))).toEqual(['build', 'new-version', 'again', null, 'change']);
    expect(startedWords(facts, 'offline-ticks')).toBe('It is built as version 1 reads it.');
    expect(startedWords(factsOf({ 'offline-ticks': { handover: 'started' } }), 'offline-ticks')).toBe('It is built as you approved it before.');
    // A change to a waiting follow-up is a change of started work, not a first rebuild.
    expect(tickKind(factsOf({ 'shared-list': { handover: 'changed', hasBase: true, baseMerged: true } }), 'shared-list')).toBe('change');
    expect(tickKind(factsOf({ 'shared-list': { handover: 'changed' } }), 'shared-list')).toBe('new-version');
  });

  it('leaves out what waits for a heist left out, near or far', () => {
    const facts = factsOf();
    const all = new Set(ALL);
    expect(keys(untickHeist(facts, all, 'shared-list'))).toEqual(['barcode-scanning']);
    expect(keys(untickHeist(facts, all, 'live-updates'))).toEqual(['barcode-scanning', 'quick-add', 'shared-list']);
    expect(keys(untickHeist(facts, all, 'offline-ticks'))).toEqual(['barcode-scanning', 'live-updates', 'quick-add', 'shared-list']);
  });

  it('leaves out what waits on a heist left out even when it was approved before: it would wait on what the plan no longer says', () => {
    for (const handover of ['changed', 'started', 'failed'] as const) {
      const facts = factsOf({ 'shared-list': { handover: 'handed-over' }, 'live-updates': { handover } });
      expect(keys(untickHeist(facts, new Set(['live-updates', 'offline-ticks']), 'live-updates')), handover).toEqual([]);
    }
    // Handed over as it reads now: what waits on it waits on that.
    expect(keys(untickHeist(factsOf({ 'shared-list': { handover: 'handed-over' } }), new Set(['offline-ticks', 'live-updates']), 'offline-ticks'))).toEqual(['live-updates']);
  });

  it('brings along what a ticked heist waits for, unless it is handed over as it reads now; never what started, is held, or has no tick', () => {
    const none = factsOf();
    expect(keys(tickHeist(none, new Set(), 'offline-ticks'))).toEqual(['live-updates', 'offline-ticks', 'shared-list']);
    expect(keys(tickHeist(factsOf({ 'shared-list': { handover: 'handed-over' } }), new Set(), 'offline-ticks'))).toEqual(['live-updates', 'offline-ticks']);
    expect(keys(tickHeist(none, new Set(['barcode-scanning']), 'quick-add'))).toEqual(['barcode-scanning', 'quick-add', 'shared-list']);
    // Changed, or stopped: it comes along as it reads now.
    for (const handover of ['changed', 'failed'] as const) {
      expect(keys(tickHeist(factsOf({ 'shared-list': { handover: 'handed-over' }, 'live-updates': { handover } }), new Set(), 'offline-ticks')), handover).toEqual(['live-updates', 'offline-ticks']);
    }
    // Started: its change goes with what waits on it.
    expect(keys(tickHeist(factsOf({ 'shared-list': { handover: 'handed-over' }, 'live-updates': { handover: 'started' } }), new Set(), 'offline-ticks'))).toEqual(['live-updates', 'offline-ticks']);
    expect(keys(tickHeist(factsOf({ 'shared-list': { handover: 'handed-over' } }), new Set(), 'shared-list'))).toEqual([]);
    expect(keys(tickHeist(factsOf({}, new Map([['shared-list', 'answer']])), new Set(), 'offline-ticks'))).toEqual([]);
    // GC never takes a tick the rules can't: one with no tick, or what needs it.
    expect(keys(settleTicks(factsOf({ 'shared-list': { handover: 'started' } }), new Set(ALL)))).toEqual(keys(ALL));
  });

  it('brings along the heists whose queued work waits on a heist ticked again, and what they wait for', () => {
    // Quick add's queued work waits on Shared list's: handing Shared list
    // over again moves it, and Barcode scanning, which it waits for, goes too.
    const moves = { 'shared-list': { handover: 'changed' as const, moves: ['quick-add'] }, 'quick-add': { handover: 'handed-over' as const } };
    expect(keys(tickHeist(factsOf(moves), new Set(), 'shared-list'))).toEqual(['barcode-scanning', 'shared-list']);
    // A changed heist that moves goes as it reads now: ticked too, and
    // left out, it takes the heist it moves with along.
    const changed = factsOf({ ...moves, 'quick-add': { handover: 'changed' } });
    const ticked = tickHeist(changed, new Set(), 'shared-list');
    expect(keys(ticked)).toEqual(['barcode-scanning', 'quick-add', 'shared-list']);
    expect(keys(untickHeist(changed, ticked, 'quick-add'))).toEqual(['barcode-scanning']);
  });

  it('a held conflict heist changed in place is amended, so its tick moves nothing and waits on no follow-up of its own', () => {
    const facts = factsOf(handedOver({
      'shared-list': { handover: 'started', amend: true, moves: ['live-updates'] },
    }));
    expect(keys(firstTicks(facts))).toEqual(['shared-list']);
    const effect = approvalEffect(facts, new Set(['shared-list']), false);
    expect([effect.refusal, effect.ticked, effect.moved, effect.waits.get('shared-list')]).toEqual([null, ['shared-list'], [], []]);
    // Without amend, its change is a follow-up that moves what waits on it.
    const ordinary = factsOf(handedOver({ 'shared-list': { handover: 'started', moves: ['live-updates'] } }));
    expect(approvalEffect(ordinary, new Set(['shared-list']), false).moved).toEqual(['live-updates']);
  });

  it('an amended heist whose earlier change still waits moves what waits on that change, or asks for it (#817)', () => {
    const amended = { handover: 'changed', hasBase: true, amend: true, moves: ['live-updates'] } as const;
    const effect = approvalEffect(factsOf(handedOver({ 'shared-list': amended })), new Set(['shared-list']), false);
    expect([effect.refusal, effect.moved, effect.waits.get('shared-list')]).toEqual([null, ['live-updates'], []]);
    const both = factsOf(handedOver({ 'shared-list': amended, 'live-updates': { handover: 'changed' } }));
    expect(approvalEffect(both, new Set(['shared-list']), false).refusal).toEqual({
      code: 'build_selection', heists: ['live-updates'],
      words: 'Live updates waits on the earlier change to Shared list, which this approval replaces: tick Live updates too, so it waits on what the plan says now.',
    });
  });

  it('gives a dropped heist that started a take-out tick, off by default, never in the first ticks, and none once taken out or not started', () => {
    const dropped: DroppedStanding[] = [
      { key: 'sync', title: 'Sync', started: true, moves: [] },
      { key: 'export', title: 'Export', started: false, moves: [] },
      { key: 'share', title: 'Share', started: true, moves: [], takeOut: true },
    ];
    const facts = factsOf(handedOver(), new Map(), dropped);
    expect(tickKind(facts, takeOutHeistId('sync'))).toBe('take-out');
    expect(tickKind(facts, takeOutHeistId('export'))).toBeNull();
    expect(tickKind(facts, takeOutHeistId('share'))).toBeNull();
    expect(keys(firstTicks(facts))).toEqual([]);
    expect(keys(tickHeist(facts, new Set(), takeOutHeistId('sync')))).toEqual([takeOutHeistId('sync')]);
    const only = approvalEffect(facts, new Set([takeOutHeistId('sync')]), false);
    expect([only.refusal, only.ticked, only.moved, only.takeOuts, only.cancels]).toEqual([null, [], [], ['sync'], ['export']]);
    expect(approvalEffect(factsOf(handedOver()), new Set(), false).refusal?.words).toBe('There is nothing to approve: every heist is handed over as it reads in this version, and the repository\'s copy is current.');
    // A take-out moves what waits on the dropped heist, as a change does.
    const waiting = factsOf(handedOver({ 'offline-ticks': { handover: 'handed-over' } }), new Map(), [{ key: 'sync', title: 'Sync', started: true, moves: ['offline-ticks'] }]);
    const moved = approvalEffect(waiting, new Set([takeOutHeistId('sync')]), false);
    expect([moved.refusal, moved.takeOuts, moved.moved]).toEqual([null, ['sync'], ['offline-ticks']]);
    const changed = approvalEffect(factsOf(handedOver({ 'offline-ticks': { handover: 'changed' } }), new Map(), [{ key: 'sync', title: 'Sync', started: true, moves: ['offline-ticks'] }]), new Set([takeOutHeistId('sync')]), false);
    expect(changed.refusal?.words).toBe('Offline ticks waits on Sync, which this approval takes out: tick Offline ticks too, so it waits on what the plan says now.');
    expect(() => approvalEffect(facts, new Set([takeOutHeistId('export')]), false)).toThrow(BuildRulesError);
  });

  it('refuses by name a heist the build plan does not have', () => {
    expect(() => tickHeist(factsOf(), new Set(), 'sync')).toThrow(BuildRulesError);
    expect(() => approvalEffect(factsOf(), new Set(['sync']), false)).toThrow(/the build plan has no heist "sync"/u);
  });
});

describe('what can\'t be ticked', () => {
  it('holds back a heist a question holds, and what waits on it near or far, each saying why on its card', () => {
    const held = heldHeists([{ reason: 'waiting', heists: ['shared-list'] }, { reason: 'newer', heists: ['barcode-scanning', 'shared-list'] }]);
    expect([...held]).toEqual([['shared-list', 'answer'], ['barcode-scanning', 'redraw']]);
    expect([...blockedTicks(factsOf({}, held))]).toEqual([
      ['shared-list', 'Waits on your answer.'],
      ['barcode-scanning', 'Waits for Margo to redraw it with your answer.'],
      ['quick-add', 'Waits for Shared list, which waits on your answer.'],
      ['live-updates', 'Waits for Shared list, which waits on your answer.'],
      ['offline-ticks', 'Waits for Shared list, which waits on your answer.'],
    ]);
    // Handed over as it reads now: neither it nor what waits on it is held back by it.
    expect([...blockedTicks(factsOf({ 'shared-list': { handover: 'handed-over' } }, new Map([['shared-list', 'answer']])))]).toEqual([]);
    // Changed: what waits on it would wait on its new version, so it is held back too.
    expect([...blockedTicks(factsOf({ 'shared-list': { handover: 'changed' } }, new Map([['shared-list', 'answer']])))].map(([key]) => key))
      .toEqual(['shared-list', 'quick-add', 'live-updates', 'offline-ticks']);
  });

  it('holds back what GC says is too large: one heist, or every heist when the answers or the plan are too long', () => {
    const held = heldHeists([{ reason: 'waiting', heists: ['quick-add'] }], [
      { kind: 'heist', heists: ['quick-add', 'live-updates'] },
      { kind: 'blueprint', heists: [] },
      { kind: 'approval', heists: [] },
    ]);
    expect([...held]).toEqual([['quick-add', 'answer'], ['live-updates', 'too-large']]);
    const blocked = blockedTicks(factsOf({}, held));
    expect(blocked.get('live-updates')).toBe('Too much for one minion: ask Margo to split it.');
    expect(blocked.get('offline-ticks')).toBe('Waits for Live updates, which is too much for one minion.');
    const answers = heldHeists([], [{ kind: 'answers', heists: ALL }]);
    expect(new Set(blockedTicks(factsOf({}, answers)).values())).toEqual(new Set(['Waits until the answers are folded into the Blueprint.']));
    const whole = heldHeists([], [{ kind: 'plan', heists: ALL }]);
    expect(new Set(blockedTicks(factsOf({}, whole)).values())).toEqual(new Set(['Waits until the Blueprint is shorter.']));
  });

  it('lets a started base be ticked for its change, and what waits on it with it', () => {
    const facts = factsOf({ 'shared-list': { handover: 'handed-over' }, 'live-updates': { handover: 'started', builtAs: 1 } });
    expect([...blockedTicks(facts)]).toEqual([]);
    expect(keys(tickHeist(facts, new Set(), 'offline-ticks'))).toEqual(['live-updates', 'offline-ticks']);
  });

  it('holds back a heist ticked again when a heist that would move with it can\'t go', () => {
    const facts = factsOf({ 'shared-list': { handover: 'changed', moves: ['quick-add'] }, 'quick-add': { handover: 'handed-over' }, 'barcode-scanning': { handover: 'handed-over' } }, new Map([['quick-add', 'answer']]));
    expect(blockedTicks(facts).get('shared-list')).toBe('Quick add would go with it, and Quick add waits on your answer.');
  });
});

describe('the first ticks', () => {
  it('ticks every heist never approved or changed since; one that stopped waits for the owner to tick it, and so does what needs it', () => {
    const facts = factsOf({ 'shared-list': { handover: 'handed-over' }, 'barcode-scanning': { handover: 'failed' }, 'live-updates': { handover: 'changed' }, 'offline-ticks': { handover: 'started' } });
    // Quick add waits on Barcode scanning, which stopped and is not ticked: it can't go alone.
    expect(keys(firstTicks(facts))).toEqual(['live-updates', 'offline-ticks']);
    expect(keys(firstTicks(factsOf({ 'shared-list': { handover: 'handed-over' }, 'barcode-scanning': { handover: 'handed-over' }, 'live-updates': { handover: 'changed' } }))))
      .toEqual(['live-updates', 'offline-ticks', 'quick-add']);
    expect(keys(firstTicks(factsOf({ 'shared-list': { handover: 'handed-over' } }, new Map([['live-updates', 'answer']]))))).toEqual(['barcode-scanning', 'quick-add']);
  });

  it('ticks a heist whose queued work waited on a dropped heist, which any approval cancels, even one that stopped', () => {
    const facts = factsOf(handedOver({ 'offline-ticks': { handover: 'failed' } }), new Map(), [{ key: 'sync', title: 'Sync', started: false, moves: ['offline-ticks'] }]);
    expect(keys(firstTicks(facts))).toEqual(['offline-ticks']);
  });
});

describe('what an approval does', () => {
  it('refuses a heist handed over as it reads now by name, and takes a started one as its change', () => {
    const facts = factsOf({ 'shared-list': { handover: 'handed-over' }, 'live-updates': { handover: 'started' } });
    expect(approvalEffect(facts, new Set(['shared-list', 'quick-add']), false).refusal)
      .toEqual({ code: 'build_selection', words: 'Shared list is already handed over as it reads in this version: untick it.', heists: ['shared-list'] });
    const change = approvalEffect(facts, new Set(['live-updates', 'offline-ticks']), false);
    expect([change.refusal, change.ticked]).toEqual([null, ['live-updates', 'offline-ticks']]);
  });

  it('moves queued work that waits on work handed over again, and refuses a changed heist left behind', () => {
    const moves = { 'shared-list': { handover: 'changed' as const, moves: ['quick-add'] }, 'barcode-scanning': { handover: 'handed-over' as const } };
    const goes = approvalEffect(factsOf({ ...moves, 'quick-add': { handover: 'handed-over' } }), new Set(['shared-list']), false);
    expect([goes.refusal, goes.ticked, goes.moved, goes.going]).toEqual([null, ['shared-list'], ['quick-add'], ['shared-list', 'quick-add']]);
    const left = approvalEffect(factsOf({ ...moves, 'quick-add': { handover: 'changed' } }), new Set(['shared-list']), false);
    expect(left.refusal).toEqual({
      code: 'build_selection',
      words: 'Quick add waits on Shared list, which this approval hands over again: tick Quick add too, so it waits on what the plan says now.',
      heists: ['quick-add'],
    });
  });

  it('refuses a heist whose prerequisites are neither ticked nor approved, naming what to tick', () => {
    expect(approvalEffect(factsOf(), new Set(['quick-add']), false).refusal?.words)
      .toBe('Quick add waits on Shared list and Barcode scanning: tick Shared list and Barcode scanning too, or approve them first.');
    expect(approvalEffect(factsOf({ 'shared-list': { handover: 'handed-over' } }), new Set(['live-updates']), false).refusal).toBeNull();
  });

  it('cancels a dropped heist that has not started, and moves what waited on it; one that started finishes', () => {
    const dropped: DroppedStanding[] = [{ key: 'sync', title: 'Sync', started: false, moves: ['offline-ticks'] }, { key: 'export', title: 'Export', started: true, moves: [] }];
    const effect = approvalEffect(factsOf(handedOver(), new Map(), dropped), new Set(), false);
    expect([effect.refusal, effect.cancels, effect.moved]).toEqual([null, ['sync'], ['offline-ticks']]);
    const changed = approvalEffect(factsOf(handedOver({ 'offline-ticks': { handover: 'changed' } }), new Map(), dropped), new Set(), false);
    expect(changed.refusal?.words).toBe('Offline ticks waits on Sync, which this approval cancels: tick Offline ticks too, so it waits on what the plan says now.');
  });

  it('moves or asks for what waits on the waiting change of a dropped heist that started, as on one that never started; its take-out says so instead (#817)', () => {
    const dropped: DroppedStanding[] = [{ key: 'sync', title: 'Sync', started: true, moves: ['offline-ticks'], changeWaits: true }];
    const effect = approvalEffect(factsOf(handedOver(), new Map(), dropped), new Set(), true);
    expect([effect.refusal, effect.cancels, effect.moved]).toEqual([null, [], ['offline-ticks']]);
    const changed = factsOf(handedOver({ 'offline-ticks': { handover: 'failed' } }), new Map(), dropped);
    expect(keys(firstTicks(changed))).toEqual(['offline-ticks']);
    expect(approvalEffect(changed, new Set(), true).refusal?.words).toBe('Offline ticks waits on the change to Sync, which this approval cancels: tick Offline ticks too, so it waits on what the plan says now.');
    expect(approvalEffect(changed, new Set([takeOutHeistId('sync')]), false).refusal?.words).toBe('Offline ticks waits on Sync, which this approval takes out: tick Offline ticks too, so it waits on what the plan says now.');
    // With no change waiting, its work goes on and nothing moves.
    const running = factsOf(handedOver({ 'offline-ticks': { handover: 'failed' } }), new Map(), [{ ...dropped[0]!, changeWaits: false }]);
    expect([keys(firstTicks(running)), approvalEffect(running, new Set(), true).refusal]).toEqual([[], null]);
  });

  it('reads a dropped heist by its newest live hand-over, but never by one stuck on its own ended work while an earlier one lives (#817)', () => {
    const hand = (entryId: string, state: 'started' | 'waiting' | 'dead', ...prerequisites: string[]) => ({ entryId, prerequisites, dead: state === 'dead', started: state === 'started' });
    const newest = (...own: ReturnType<typeof hand>[]): string | undefined => droppedNewest(own, (item) => item)?.entryId;
    expect(newest()).toBeUndefined();
    expect(newest(hand('a', 'dead'))).toBeUndefined();
    expect(newest(hand('a', 'started'), hand('b', 'waiting', 'a'))).toBe('b');
    expect(newest(hand('a', 'started'), hand('b', 'dead', 'a'))).toBe('a');
    // Stuck behind b, which ended: a still stands.
    expect(newest(hand('a', 'started'), hand('b', 'dead', 'a'), hand('c', 'waiting', 'b'))).toBe('a');
    // One that started is not stuck, whatever its base became.
    expect(newest(hand('a', 'started'), hand('b', 'dead', 'a'), hand('c', 'started', 'b'))).toBe('c');
    // Nothing else lives: the stuck one itself, so an approval cancels it.
    expect(newest(hand('b', 'dead'), hand('c', 'waiting', 'b'))).toBe('c');
  });

  it('refuses an approval that does nothing, and takes one that only puts the copy in', () => {
    expect(approvalEffect(factsOf(handedOver()), new Set(), false).refusal?.words)
      .toBe('There is nothing to approve: every heist is handed over as it reads in this version, and the repository\'s copy is current.');
    const copy = approvalEffect(factsOf(handedOver()), new Set(), true);
    expect([copy.refusal, copy.copy, copy.going]).toEqual([null, true, []]);
  });

  it('says what each heist that goes waits for to be merged, and none when the minions can take it at once', () => {
    expect([...approvalEffect(factsOf(), new Set(ALL), false).waits]).toEqual([
      ['shared-list', []],
      ['barcode-scanning', []],
      ['quick-add', ['shared-list', 'barcode-scanning']],
      ['live-updates', ['shared-list']],
      ['offline-ticks', ['live-updates']],
    ]);
    expect(approvalEffect(factsOf({ 'shared-list': { handover: 'handed-over', merged: true } }), new Set(['live-updates']), false).waits.get('live-updates')).toEqual([]);
    expect(approvalEffect(factsOf({ 'shared-list': { handover: 'handed-over' } }), new Set(['live-updates']), false).waits.get('live-updates')).toEqual(['shared-list']);
  });

  it('says a heist that goes waits for its own started work until that is merged, whatever takes it there (#817)', () => {
    const waits = (stand: Stand, ticked = 'shared-list') => approvalEffect(factsOf(handedOver({ 'shared-list': stand })), new Set([ticked]), false).waits.get('shared-list');
    const running = { hasBase: true, baseMerged: false };
    expect(waits({ handover: 'started', ...running })).toEqual(['shared-list']);
    // Tried again on work still running, or on a take-out still running.
    expect(waits({ handover: 'failed', ...running })).toEqual(['shared-list']);
    expect(waits({ handover: 'failed', ...running, takenOut: true })).toEqual(['shared-list']);
    // That work is merged, or died: it starts now.
    expect(waits({ handover: 'failed', hasBase: true, baseMerged: true })).toEqual([]);
    expect(waits({ handover: 'failed' })).toEqual([]);
    // An amendment goes to the running minion.
    expect(waits({ handover: 'started', ...running, amend: true })).toEqual([]);
    // One that moves without a tick waits for its own work too.
    const moving = factsOf(handedOver({ 'shared-list': { handover: 'failed', moves: ['live-updates'] }, 'live-updates': { handover: 'handed-over', ...running } }));
    const effect = approvalEffect(moving, new Set(['shared-list']), false);
    expect([effect.moved, effect.waits.get('live-updates')]).toEqual([['live-updates'], ['live-updates', 'shared-list']]);
  });

  it('can be approved only with a repository and an agreed Blueprint, and something to approve as the page opens it', () => {
    const open = { agreed: true, repo: true };
    expect(canApprove(factsOf(), open)).toBe(true);
    expect(canApprove(factsOf(), { ...open, agreed: false })).toBe(false);
    // No repository: nothing to approve.
    expect(canApprove(factsOf(), { ...open, repo: false })).toBe(false);
    // Nothing left to approve: all handed over, and the copy alone calls no one.
    expect(canApprove(factsOf(handedOver()), open)).toBe(false);
    // The whole plan held by a limit: nothing opens ticked.
    expect(canApprove(factsOf({}, heldHeists([], [{ kind: 'plan', heists: ALL }])), open)).toBe(false);
    // One heist stopped has its own row and asks for no approval.
    expect(canApprove(factsOf(handedOver({ 'barcode-scanning': { handover: 'failed' } })), open)).toBe(false);
    // A changed heist opens ticked: something to approve.
    expect(canApprove(factsOf(handedOver({ 'barcode-scanning': { handover: 'changed' } })), open)).toBe(true);
    // A started heist whose version changed has its change ticked by firstTicks.
    expect(canApprove(factsOf(handedOver({ 'live-updates': { handover: 'started' } })), open)).toBe(true);
    // A dropped heist not started is cancelled by an approval: that waits on the owner.
    expect(canApprove(factsOf(handedOver(), new Map(), [{ key: 'sync', title: 'Sync', started: false, moves: [] }]), open)).toBe(true);
    // A dropped started heist's take-out is off by default: no approval waits on it.
    expect(canApprove(factsOf(handedOver(), new Map(), [{ key: 'sync', title: 'Sync', started: true, moves: [] }]), open)).toBe(false);
  });
});

describe('the route\'s words', () => {
  const body = { surface: 'plan-room', revision: 2, sha256: 'a'.repeat(64), selected: ['shared-list'], blueprintFile: true };

  it('reads an approval\'s body as the route does, refusing a bad one in its words', () => {
    expect(readApproveBody(body)).toEqual({ revision: 2, sha256: 'a'.repeat(64), selected: ['shared-list'], blueprintFile: true, repository: null });
    expect(readApproveBody({ ...body, repository: { name: 'pantry-pal', host: 'GitHub.com' } })).toEqual({ revision: 2, sha256: 'a'.repeat(64), selected: ['shared-list'], blueprintFile: true, repository: { name: 'pantry-pal', host: 'github.com' } });
    const refused = (input: Record<string, unknown>): string => {
      const read = readApproveBody(input);
      if (!isBodyRefusal(read)) throw new Error('expected a refusal');
      return `${read.status} ${read.code}: ${read.words}`;
    };
    expect(refused({ ...body, surface: 'board' })).toBe('403 build_owner_only: Only the owner approves a build plan, on the Plan page. Tell them it is ready.');
    expect(refused({ ...body, extra: 1 })).toBe('400 plan_invalid: the body has an unknown field "extra" (allowed: surface, revision, sha256, selected, blueprintFile, repository, profiles, decision)');
    const shape = '400 plan_invalid: repository names the one GC creates for a plan without one: {"name": "pantry-pal", "host": "github.com"}, with "owner": "octo-org" to put it in one of your organisations';
    expect(refused({ ...body, repository: { name: 'pantry-pal' } })).toBe(shape);
    // #805: where it lives, as sent; absent, the signed-in account.
    expect(readApproveBody({ ...body, repository: { name: 'pantry-pal', host: 'github.com', owner: 'Octo-Org' } })).toMatchObject({ repository: { name: 'pantry-pal', host: 'github.com', owner: 'Octo-Org' } });
    for (const owner of ['', 5, null, 'o'.repeat(201)]) expect(refused({ ...body, repository: { name: 'pantry-pal', host: 'github.com', owner } }), String(owner)).toBe(shape);
    expect(refused({ ...body, revision: 0 })).toBe('400 plan_invalid: revision is the Blueprint version you read, a whole number from 1');
    expect(refused({ ...body, sha256: 'A'.repeat(64) })).toMatch(/^400 plan_invalid: sha256 is/u);
    expect(refused({ ...body, selected: ['shared-list', 'shared-list'] })).toBe('400 plan_invalid: selected lists the heists you ticked, by key, each once');
    expect(refused({ ...body, blueprintFile: 'yes' })).toMatch(/^400 plan_invalid: blueprintFile says/u);
  });

  it('says what an approval queued, as the pipeline sees it, with the copy, what goes again and what it cancelled', () => {
    const states = ['ready', 'ready', 'waiting', 'waiting', 'waiting'];
    const handed = ALL.map((key, index) => ({ key, state: states[index]! }));
    expect(approvalWords('Pantry Pal', handed, false, [], [])).toBe('The build plan for Pantry Pal was approved. GC queued 5 heists: 2 can start now, 3 wait for others.');
    expect(queuedWords([{ state: 'ready' }])).toBe('GC queued 1 heist: it can start now.');
    expect(queuedWords([{ state: 'admitted' }, { state: 'waiting' }])).toBe('GC queued 2 heists: 1 has started, 1 waits for others.');
    expect(queuedWords([])).toBeNull();
    expect(approvalWords('Pantry Pal', [{ key: 'shared-list', state: 'ready' }], true, [{ key: 'shared-list', title: 'Shared list' }, { key: 'sync', title: 'Sync' }], ['Shared list'])).toBe(
      'The build plan for Pantry Pal was approved. GC queued 1 heist: it can start now. A copy of the plan goes into the repository. '
      + 'Shared list goes again: the earlier hand-over failed or was cancelled. Shared list replaces the one handed over before, which had not started. '
      + 'Sync is no longer in the plan and was cancelled before it started.',
    );
    expect(alreadyWords('Pantry Pal')).toBe('This approval of Pantry Pal went through already: nothing is handed over twice.');
  });

  it('refuses held heists in the words the Blueprint page shows, saying what to untick to approve the rest', () => {
    const doc = pantry();
    const titles = new Map(doc.build!.heists.map((heist) => [heist.key, heist.title]));
    const hold: BuildHold = { key: 'sign-in', reason: 'waiting', steps: [], wholePlan: false, heists: ['live-updates'] };
    const words = holdWords(hold, 'How do you two sign in?', titles);
    const held = heldRefusal([hold], [], new Set(['shared-list', 'live-updates']), () => 'How do you two sign in?', titles);
    expect(held).toEqual({ words: `${words.lead} ${words.why} Untick Live updates to approve the rest now.`, held: ['live-updates'] });
    expect(heldRefusal([hold], [], new Set(['shared-list']), () => '', titles)).toBeNull();
    expect(heldRefusal([], [{ kind: 'heist', heists: ['live-updates'], words: 'Too much.' }], new Set(['live-updates']), () => '', titles)).toEqual({ words: 'Too much.', held: ['live-updates'] });
  });

  it('says what changed between the version read and the newest, heist by heist', () => {
    const before = pantry();
    const heists = before.build!.heists;
    const after: BlueprintDocument = {
      ...before,
      build: { ...before.build!, heists: [...heists.filter((heist) => heist.key !== 'offline-ticks').map((heist) => (heist.key === 'live-updates' ? { ...heist, goal: `${heist.goal} Faster.` } : heist)), { ...heists[1]!, key: 'sync', title: 'Sync' }] },
    };
    const changed = versionChanges(before, after);
    expect(changed.words).toBe('Live updates changed; Sync is new; Offline ticks is gone');
    expect(changed.changes.map((item) => `${item.key}:${item.change}`)).toEqual(['live-updates:changed', 'sync:new', 'offline-ticks:removed']);
    expect(versionChanges(before, before).words).toBe('its build plan reads the same, but other parts of the Blueprint changed');
  });
});

describe('a decision board\'s press while another board waits (#819)', () => {
  const view = (heists: Readonly<Record<string, Partial<BoardViewFacts['heists'][number]>>>, holds: readonly BuildHold[], extra: Partial<BoardViewFacts> = {}): BoardViewFacts => ({
    heists: ALL.map((key) => ({ key, handover: 'handed-over', entry: { state: 'waiting', job: null }, moves: [], ...heists[key] })),
    dropped: [], holds, limits: [], approvals: [], ...extra,
  });
  const boardB = (heists: readonly string[]): BuildHold => ({ key: 'board-b', reason: 'waiting', steps: [], wholePlan: false, heists, board: true });
  const press = (doc: BlueprintDocument, facts: BoardViewFacts, releases: readonly string[]) => boardPress(doc, doc.build!, facts, { key: 'board-a', releases });

  it('goes past the other board\'s hold, but never for a heist a dashed step holds or one amended in place', () => {
    const doc = pantry();
    const facts = view({ 'live-updates': { handover: 'changed', moves: ['offline-ticks'] } }, [boardB(['live-updates', 'offline-ticks'])]);
    const goes = press(doc, facts, ['live-updates']);
    expect([keys(goes.ticks), [...goes.blocked], goes.holds]).toEqual([['live-updates'], [], []]);
    // A step dashed on the other board: its heist is never handed over.
    const covered = doc.build!.heists.find((heist) => heist.key === 'live-updates')!.covers[0]!;
    const dashed: BlueprintDocument = { ...doc, flow: { ...doc.flow!, steps: doc.flow!.steps.map((step, at) => (at === 0 ? { ...step, unsure: 'board-b', requirements: [covered] } : step)) } };
    const stopped = press(dashed, facts, ['live-updates']);
    expect([keys(stopped.ticks), [...stopped.blocked]]).toEqual([[], [['live-updates', 'Waits on your answer.']]]);
    expect(stopped.holds[0]!.heists).toContain('live-updates');
    // Amended in place, the change would reach the running minion before board B's choice.
    const running = view({ 'shared-list': { handover: 'started', amend: true, entry: { state: 'admitted', job: 'working' } }, 'live-updates': { handover: 'changed' } }, [boardB(['shared-list'])]);
    expect([...press(doc, running, ['live-updates']).blocked]).toEqual([['live-updates', 'Waits for Shared list, which waits on your answer.']]);
  });

  it('still waits for an ordinary answer and a limit', () => {
    const facts = (holds: readonly BuildHold[], limits: BoardViewFacts['limits'] = []) => view({ 'live-updates': { handover: 'changed', moves: ['offline-ticks'] } }, holds, { limits });
    const { board: _board, ...ordinary } = boardB(['offline-ticks']);
    expect([...press(pantry(), facts([ordinary]), ['live-updates']).blocked.values()]).toEqual(['Offline ticks would go with it, and Offline ticks waits on your answer.']);
    expect([...press(pantry(), facts([], [{ kind: 'heist', heists: ['live-updates'] }]), ['live-updates']).blocked.values()]).toEqual(['Too much for one minion: ask Margo to split it.']);
  });

  it('takes along what every approval moves: a changed heist whose work waits on a dropped heist\'s', () => {
    const facts = view({ 'quick-add': { handover: 'changed' }, 'live-updates': { handover: 'changed' } }, [], { dropped: [{ key: 'sync', title: 'Sync', started: false, moves: ['quick-add'] }] });
    const goes = press(pantry(), facts, ['live-updates']);
    expect(keys(goes.ticks)).toEqual(['live-updates', 'quick-add']);
    expect(approvalEffect(goes.facts, goes.ticks, false, true).refusal).toBeNull();
  });
});
