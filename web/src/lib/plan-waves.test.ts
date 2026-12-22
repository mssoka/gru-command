import { describe, expect, it } from 'vitest';
import { parseBlueprintDocument, type BlueprintDocument, type BuildPlan } from '../../../src/plans/blueprint-doc.js';
import { HEIST_STATES, type HeistState } from '../../../src/plans/build-status-types.js';
import { PANTRY_AGREED, exampleDocument, largestBuildDocument } from '../../mock/plan-examples.js';
import {
  BUILD_REFUSAL_WORDS,
  approvalEffect,
  firstTicks,
  takeOutHeistId,
  tickKind,
  untickHeist,
  type BuildFacts,
  type BuildHandover,
  type DroppedStanding,
  type HeistStanding,
  type HeldBy,
} from '../../../src/plans/build-rules.js';
import {
  ACCOUNT_NOTE,
  AGREE_ANSWERS_WAKE_WORDS,
  AGREE_FIRST_WORDS,
  UNKNOWN_WORDS,
  WAVE_TONES,
  WavesError,
  approvableNow,
  approveSentence,
  approveSentenceParts,
  approvedBeforeWords,
  approvedStill,
  agreeWait,
  approveWait,
  buildFactsOf,
  changeLine,
  cutAtWord,
  choiceOf,
  handoverIn,
  heistSteps,
  jobHref,
  keptChoice,
  leftOutWords,
  linesBottom,
  pressOf,
  readingsOf,
  roundedPath,
  sentenceOf,
  statusLook,
  unknownHandovers,
  waitLines,
  waveColumns,
  whyItWaits,
  type ApproveWhat,
  type BuildViewFacts,
  type CardBox,
  type WaitLine,
} from './plan-waves.js';

const pantry = (): BlueprintDocument => exampleDocument(PANTRY_AGREED);
const build = (doc: BlueprintDocument): BuildPlan => doc.build!;
const keys = (set: ReadonlySet<string>): readonly string[] => [...set].sort();

/** Cards laid out as the page lays them: columns `width` wide with `gap`
 * between, each card's height from `height`, 12 apart. */
function boxesOf(doc: BlueprintDocument, height: (key: string, index: number) => number, width = 200, gap = 48): readonly CardBox[] {
  return waveColumns(doc).flatMap((column, index) => {
    let top = 30;
    return column.cards.map((card, nth) => {
      const h = height(card.key, nth);
      const out = { key: card.key, column: index, left: index * (width + gap), right: index * (width + gap) + width, top, bottom: top + h };
      top += h + 12;
      return out;
    });
  });
}

/** Whether a straight piece of a line goes through a card's inside. */
function crosses(a: { x: number; y: number }, b: { x: number; y: number }, box: CardBox): boolean {
  if (a.x === b.x) return a.x > box.left && a.x < box.right && Math.max(a.y, b.y) > box.top && Math.min(a.y, b.y) < box.bottom;
  if (a.y === b.y) return a.y > box.top && a.y < box.bottom && Math.max(a.x, b.x) > box.left && Math.min(a.x, b.x) < box.right;
  throw new Error('a line turns only at right angles');
}

function crossings(lines: readonly WaitLine[], boxes: readonly CardBox[]): readonly string[] {
  return lines.flatMap((line) => line.points.slice(1).flatMap((point, index) =>
    boxes.filter((box) => crosses(line.points[index]!, point, box)).map((box) => `${line.from}>${line.to} crosses ${box.key}`)));
}

describe('the waves as columns', () => {
  it('stands each heist in the column the order in words gives it, with what it builds in the requirements\' words and why it waits', () => {
    const columns = waveColumns(pantry());
    expect(columns.map((column) => [column.lead, column.together, column.cards.map((card) => card.title)])).toEqual([
      ['First', '2 at the same time', ['Shared list', 'Barcode scanning']],
      ['Then', '2 at the same time', ['Quick add', 'Live updates']],
      ['Last', null, ['Offline ticks']],
    ]);
    const quick = columns[1]!.cards[0]!;
    expect(quick.builds).toEqual([{ id: 'R3', text: 'Adding something takes one scan or a few typed letters.' }]);
    expect(quick.after.map((entry) => entry.title)).toEqual(['Shared list', 'Barcode scanning']);
    expect(quick.why).toBe('After Shared list and Barcode scanning are merged, because it puts what you scan on the shared list.');
    expect(columns[0]!.cards[0]!.why).toBeNull();
  });

  it('says why a heist waits as a sentence of its own, whatever its reason ends with', () => {
    expect(whyItWaits(['Accounts'], 'lists belong to an account')).toBe('After Accounts is merged, because lists belong to an account.');
    expect(whyItWaits(['A', 'B', 'C'], 'it needs all three!')).toBe('After A, B and C are merged, because it needs all three!');
    expect(whyItWaits(['A'], null)).toBe('After A is merged.');
    expect(whyItWaits([], null)).toBeNull();
  });

  it('refuses by name a document with no build plan', () => {
    expect(() => waveColumns({ requirements: [], build: null })).toThrow(WavesError);
  });
});

type Stand = Partial<HeistStanding> & { readonly handover: BuildHandover };

function factsOf(standing: Readonly<Record<string, Stand>> = {}, held: ReadonlyMap<string, HeldBy> = new Map(), dropped: readonly DroppedStanding[] = [], plan: BuildPlan = build(pantry())): BuildFacts {
  return {
    build: plan,
    standing: new Map(Object.entries(standing).map(([key, value]) => [key, { merged: false, moves: [], builtAs: null, hasBase: false, baseMerged: false, changes: [], unknown: false, ...value }])),
    dropped,
    held,
  };
}

const ALL = ['shared-list', 'barcode-scanning', 'quick-add', 'live-updates', 'offline-ticks'];

/** A build view as GC sends it, of the heists given; the rest new. */
function viewOf(heists: Readonly<Record<string, { readonly handover: string; readonly job?: string | null; readonly moves?: readonly string[] }>>, extra: Partial<BuildViewFacts> = {}): BuildViewFacts {
  return {
    heists: Object.entries(heists).map(([key, value]) => ({
      key,
      handover: value.handover,
      entry: value.handover === 'new' ? null : { job: value.job ?? null },
      moves: value.moves ?? [],
    })),
    dropped: [],
    holds: [],
    limits: [],
    approvals: [],
    ...extra,
  };
}

describe('GC\'s facts for the shared rules', () => {
  const plan = build(pantry());

  it('reads how each heist stands, whether its work is merged and which version it is built as', () => {
    const facts = buildFactsOf(plan, viewOf(
      { 'shared-list': { handover: 'handed-over', job: 'merged' }, 'live-updates': { handover: 'started' } },
      { approvals: [{ revision: 1, selected: ['live-updates'], moved: [] }, { revision: 2, selected: ['shared-list'], moved: [] }] },
    ), true);
    expect(facts.standing.get('shared-list')).toEqual({ handover: 'handed-over', merged: true, moves: [], builtAs: 2, hasBase: false, baseMerged: false, changes: [], unknown: false });
    // The newest approval that handed it over says the version it is built as.
    expect(facts.standing.get('live-updates')).toEqual({ handover: 'started', merged: false, moves: [], builtAs: 1, hasBase: false, baseMerged: false, changes: [], unknown: false });
    expect(buildFactsOf(plan, null, true).standing.size).toBe(0);
  });

  it('counts holds and limits only on the version GC builds from', () => {
    const view = viewOf({}, { holds: [{ reason: 'waiting', heists: ['shared-list'] }], limits: [{ kind: 'heist', heists: ['quick-add'] }] });
    expect([...buildFactsOf(plan, view, true).held]).toEqual([['shared-list', 'answer'], ['quick-add', 'too-large']]);
    expect(buildFactsOf(plan, view, false).held.size).toBe(0);
  });

  it('takes a handover this page doesn\'t know as one that started: no tick, and what waits on it held back', () => {
    const view = viewOf({ 'shared-list': { handover: 'paused' } });
    expect([...unknownHandovers(view)]).toEqual(['shared-list']);
    const facts = buildFactsOf(plan, view, true);
    expect(handoverIn(facts, 'shared-list')).toBe('started');
    expect(tickKind(facts, 'shared-list')).toBeNull();
    expect(keys(firstTicks(facts))).toEqual(['barcode-scanning']);
  });

  it('says whether there is something to approve, by the same rules as the route', () => {
    const doc = pantry();
    const open = { repo: 'pantry' };
    expect(approvableNow(doc, { ...viewOf({}), ...open })).toBe(true);
    expect(approvableNow({ ...doc, shape: 'drafting' }, { ...viewOf({}), ...open })).toBe(false);
    expect(approvableNow(doc, { ...viewOf({}), ...open, repo: null })).toBe(false);
    const done = viewOf(Object.fromEntries(ALL.map((key) => [key, { handover: 'handed-over' }])));
    expect(approvableNow(doc, { ...done, ...open })).toBe(false);
    // The copy alone is offered quietly: it calls no one.
    expect(approvableNow(doc, { ...done, ...open })).toBe(false);
    // A stopped heist has its own row and asks for no approval.
    expect(approvableNow(doc, { ...viewOf(Object.fromEntries(ALL.map((key) => [key, { handover: key === 'barcode-scanning' ? 'failed' : 'handed-over' }]))), ...open })).toBe(false);
    // The whole plan held: nothing opens ticked.
    expect(approvableNow(doc, { ...viewOf({}, { limits: [{ kind: 'plan', heists: ALL }] }), ...open })).toBe(false);
    // A heist this version dropped, not started, is cancelled by an approval: that waits on the owner.
    expect(approvableNow(doc, { ...done, dropped: [{ key: 'sync', title: 'Sync', started: false }], ...open })).toBe(true);
    // GC said what this page doesn't know: nothing is offered.
    expect(approvableNow(doc, { ...viewOf({ 'shared-list': { handover: 'paused' } }), ...open })).toBe(false);
  });
});

describe('the owner\'s choice', () => {
  const doc = pantry();
  const plan = build(doc);
  const facts = factsOf();
  const readings = readingsOf({ ...doc, build: plan }, facts);
  const changed = (key: string): BlueprintDocument & { readonly build: BuildPlan } =>
    ({ ...doc, build: { ...plan, heists: plan.heists.map((heist) => (heist.key === key ? { ...heist, goal: `${heist.goal} Faster.` } : heist)) } });

  it('starts with the first ticks, and keeps what the owner unticked while each heist reads the same', () => {
    expect(keptChoice(facts, null, readings)).toEqual({ ticks: firstTicks(facts), lines: [] });
    const unticked = untickHeist(facts, firstTicks(facts), 'barcode-scanning');
    expect(keys(unticked)).toEqual(['live-updates', 'offline-ticks', 'shared-list']);
    const choice = choiceOf(facts, unticked, readings);
    // Read again, nothing changed: the owner's choice stands, with no word.
    expect(keptChoice(facts, choice, readingsOf({ ...doc, build: plan }, facts))).toEqual({ ticks: unticked, lines: [] });
  });

  it('ticks a heist Margo changed again, and says so beside Approve; never a silent tick', () => {
    const unticked = untickHeist(facts, firstTicks(facts), 'live-updates');
    const choice = choiceOf(facts, unticked, readings);
    const next = changed('live-updates');
    const nextFacts = factsOf({}, new Map(), [], next.build);
    const kept = keptChoice(nextFacts, choice, readingsOf(next, nextFacts));
    expect(keys(kept.ticks)).toEqual(['barcode-scanning', 'live-updates', 'quick-add', 'shared-list']);
    expect(kept.lines).toEqual(['Margo changed Live updates: it is ticked again, look before you approve.']);
    // A heist that reads the same keeps the owner's choice: Offline ticks stays unticked.
    expect(kept.ticks.has('offline-ticks')).toBe(false);
  });

  it('keeps a take-out the owner ticked across a read, and never ticks one by default', () => {
    const dropped = factsOf(Object.fromEntries(ALL.map((key) => [key, { handover: 'handed-over' as const }])), new Map(), [{ key: 'sync', title: 'Sync', started: true, moves: [] }]);
    const takeOutKey = takeOutHeistId('sync');
    expect(firstTicks(dropped).has(takeOutKey)).toBe(false);
    const choice = choiceOf(dropped, new Set([takeOutKey]), readingsOf({ ...doc, build: plan }, dropped));
    expect(keptChoice(dropped, choice, readingsOf({ ...doc, build: plan }, dropped)).ticks.has(takeOutKey)).toBe(true);
    // Once it is being taken out, the old tick goes without a word.
    const taken = factsOf(Object.fromEntries(ALL.map((key) => [key, { handover: 'handed-over' as const }])), new Map(), [{ key: 'sync', title: 'Sync', started: true, moves: [], takeOut: true }]);
    expect(keptChoice(taken, choice, readingsOf({ ...doc, build: plan }, taken)).ticks.has(takeOutKey)).toBe(false);
  });

  it('says a heist Margo added is ticked; one that now reads as handed over loses its tick without a word', () => {
    const choice = choiceOf(facts, untickHeist(facts, firstTicks(facts), 'barcode-scanning'), readings);
    const added: BuildPlan = { ...plan, heists: [...plan.heists, { ...plan.heists[1]!, key: 'sync', title: 'Sync' }] };
    const addedFacts = factsOf({}, new Map(), [], added);
    expect(keptChoice(addedFacts, choice, readingsOf({ ...doc, build: added }, addedFacts)).lines).toEqual(['Margo added Sync: it is ticked, look before you approve.']);
    const handed = factsOf({ 'shared-list': { handover: 'handed-over' } });
    const kept = keptChoice(handed, choice, readingsOf({ ...doc, build: plan }, handed));
    expect([kept.ticks.has('shared-list'), kept.lines]).toEqual([false, []]);
  });
});

describe('the owner\'s choice and what holds a heist back', () => {
  it('drops a tick a hold now stands on, and what goes with it, without a line: the card says why', () => {
    const doc = pantry();
    const facts = factsOf();
    const readings = readingsOf({ ...doc, build: build(doc) }, facts);
    const choice = choiceOf(facts, firstTicks(facts), readings);
    const held = factsOf({}, new Map([['shared-list', 'answer']]));
    const kept = keptChoice(held, choice, readingsOf({ ...doc, build: build(doc) }, held));
    expect([keys(kept.ticks), kept.lines]).toEqual([['barcode-scanning'], []]);
  });
});

describe('what is left out', () => {
  const plan = build(pantry());
  const all = new Set(ALL);
  const none = factsOf();

  it('says what waits for a later approval before the owner presses, each heist left out on its own with what goes with it', () => {
    expect(leftOutWords(none, all, new Set())).toEqual([]);
    expect(leftOutWords(none, untickHeist(none, all, 'shared-list'), new Set())).toEqual([
      'Shared list waits for a later approval, and so do Quick add, Live updates and Offline ticks: they wait for it.',
    ]);
    expect(leftOutWords(none, untickHeist(none, all, 'offline-ticks'), new Set())).toEqual(['Offline ticks waits for a later approval.']);
    expect(leftOutWords(none, untickHeist(none, untickHeist(none, all, 'live-updates'), 'barcode-scanning'), new Set())).toEqual([
      'Barcode scanning waits for a later approval, and so does Quick add: it waits for it.',
      'Live updates waits for a later approval, and so does Offline ticks: it waits for it.',
    ]);
    // Heists said elsewhere are not left out.
    expect(leftOutWords(none, new Set(['quick-add']), new Set(['shared-list', 'barcode-scanning']))).toEqual([
      'Live updates waits for a later approval, and so does Offline ticks: it waits for it.',
    ]);
    expect(plan.heists.length).toBe(5);
  });

  it('says why a heist waits when what it waits for was approved before and is not ticked, and what to tick', () => {
    const stopped = factsOf({ 'shared-list': { handover: 'failed' } });
    expect(leftOutWords(stopped, firstTicks(stopped), new Set(['shared-list']))).toEqual([
      'Quick add waits for Shared list, which stopped: tick Shared list to approve Quick add too.',
      'Live updates waits for Shared list, which stopped: tick Shared list to approve Live updates too, and so does Offline ticks: it waits for it.',
    ]);
    const changedSince = factsOf({ 'barcode-scanning': { handover: 'changed' }, 'shared-list': { handover: 'handed-over' } });
    expect(leftOutWords(changedSince, new Set(['live-updates', 'offline-ticks']), new Set(['shared-list', 'barcode-scanning']))).toEqual([
      'Quick add waits for Barcode scanning, which changed since you approved it: tick Barcode scanning to approve Quick add too.',
    ]);
  });
});

describe('what an approval means for heists approved before', () => {
  const stand = { 'shared-list': { handover: 'handed-over' as const }, 'barcode-scanning': { handover: 'failed' as const, moves: ['quick-add'] }, 'quick-add': { handover: 'changed' as const }, 'live-updates': { handover: 'changed' as const, moves: ['offline-ticks'] }, 'offline-ticks': { handover: 'handed-over' as const } };
  const facts = factsOf(stand);

  it('says what moves onto a heist handed over again, and a changed one left unticked', () => {
    expect(approvedBeforeWords(facts, approvalEffect(facts, new Set(['barcode-scanning', 'quick-add', 'live-updates']), false))).toEqual([
      'GC hands Offline ticks over again too: it waits on Live updates.',
    ]);
    expect(approvedBeforeWords(facts, approvalEffect(facts, new Set(['barcode-scanning', 'quick-add']), false))).toEqual([
      'Live updates changed since you approved it: left unticked, it is built as you approved it.',
    ]);
    // Held back, it says why on its card instead.
    const held = factsOf(stand, new Map([['live-updates', 'answer']]));
    expect(approvedBeforeWords(held, approvalEffect(held, new Set(['barcode-scanning', 'quick-add']), false))).toEqual([]);
    // Amended in place, with an earlier change waiting: what waited on that
    // change waits on the heist's own running work (#817).
    const amended = factsOf({ ...stand, 'shared-list': { handover: 'changed', hasBase: true, amend: true, moves: ['quick-add'] }, 'barcode-scanning': { handover: 'handed-over' }, 'live-updates': { handover: 'handed-over' }, 'quick-add': { handover: 'handed-over' } });
    expect(approvedBeforeWords(amended, approvalEffect(amended, new Set(['shared-list']), false))).toEqual([
      'GC hands Quick add over again too: it waits on Shared list.',
    ]);
  });

  it('says what moves because a heist this version dropped is cancelled', () => {
    const dropped = factsOf(Object.fromEntries(ALL.map((key) => [key, { handover: 'handed-over' as const }])), new Map(), [{ key: 'sync', title: 'Sync', started: false, moves: ['offline-ticks'] }]);
    expect(approvedBeforeWords(dropped, approvalEffect(dropped, new Set(), false))).toEqual([
      'GC hands Offline ticks over again too: it waited on Sync, which this version no longer has.',
    ]);
    // One that started, with a change waiting: only that change is cancelled (#817).
    const change = { ...dropped, dropped: [{ ...dropped.dropped[0]!, started: true, changeWaits: true }] };
    expect(approvedBeforeWords(change, approvalEffect(change, new Set(), true))).toEqual([
      'GC hands Offline ticks over again too: it waited on the change to Sync, which this approval cancels.',
    ]);
  });
});

describe('why Approve waits', () => {
  it('says why Approve waits, in the order GC refuses, and nothing once it can be pressed', () => {
    const ready = { planName: 'Pantry Pal', turn: 'idle', agreed: true, repo: 'pantry-pal', sameVersion: true, notesWaiting: [], unknown: false, ticked: 5, tickable: 5, alsoDoes: true, refusal: null } as const;
    expect(approveWait(ready)).toBeNull();
    expect(approveWait({ ...ready, unknown: true, turn: 'thinking' })).toBe(UNKNOWN_WORDS);
    expect(approveWait({ ...ready, turn: 'thinking', repo: null })).toBe('Margo is working on the plan. Approve once she has finished, so what you approve is what you read.');
    expect(approveWait({ ...ready, turn: 'queued' })).toBe('Margo is about to work on the plan. Approve once she has finished, so what you approve is what you read.');
    expect(approveWait({ ...ready, repo: null, agreed: false })).toBe("Pantry Pal has no repository yet, so its build can't start.");
    expect(approveWait({ ...ready, sameVersion: false, agreed: false })).toBe('Reading the newest version…');
    expect(approveWait({ ...ready, agreed: false, ticked: 0 })).toBe('This is a draft: agree the Blueprint with Margo first, then approve its build plan.');
    // A note the owner sent waits for Margo: GC's own words, before the press.
    const note = { id: 'N1', on: 'the heist "shared-list" of the build plan' };
    expect(approveWait({ ...ready, agreed: false, notesWaiting: [note] })).toBe('This is a draft: agree the Blueprint with Margo first, then approve its build plan.');
    expect(approveWait({ ...ready, ticked: 0, alsoDoes: false, notesWaiting: [note] })).toBe(BUILD_REFUSAL_WORDS.notesWaiting([note]));
    expect(approveWait({ ...ready, notesWaiting: [note, { id: 'N2', on: 'What it is' }] })).toBe('Margo has not closed your notes N1 and N2 yet: approve once she has, so the plan you approve takes them in.');
    // Nothing ticked: Approve still puts the copy in, or cancels what was dropped.
    expect(approveWait({ ...ready, ticked: 0 })).toBeNull();
    expect(approveWait({ ...ready, ticked: 0, alsoDoes: false })).toBe('Tick at least one heist to approve it.');
    expect(approveWait({ ...ready, ticked: 0, tickable: 0, alsoDoes: false })).toBe('Nothing can be approved yet: what holds it back is said above.');
    // What the route would refuse is said before the press.
    expect(approveWait({ ...ready, refusal: 'Quick add waits on Shared list: tick Shared list too, or approve it first.' })).toBe('Quick add waits on Shared list: tick Shared list too, or approve it first.');
  });

  it('says why Agree the Blueprint waits: Margo at work, the newest version still being read, then GC\'s own words; nothing once it can be pressed (#808)', () => {
    const ready = { turn: 'idle', answersWake: false, sameVersion: true, agree: { ready: true, words: null }, askAgain: null } as const;
    expect(agreeWait(ready)).toBeNull();
    // Margo owes an answer she is not drawing (#808 A6): GC's words, then
    // the retry row's, so the owner learns why no next version comes. A
    // version that can be agreed says nothing of it.
    const since = 'Version 3 of Pantry Pal was drawn before your answer to “How do you two sign in?”: agree the next version Margo writes from it.';
    expect(agreeWait({ ...ready, agree: { ready: false, words: since }, askAgain: 'Margo has not drawn your last answer into the plan yet.' }))
      .toBe(`${since} Margo has not drawn your last answer into the plan yet.`);
    expect(agreeWait({ ...ready, askAgain: 'Margo has not drawn your last answer into the plan yet.' })).toBeNull();
    expect(agreeWait({ ...ready, turn: 'thinking', sameVersion: false })).toBe('Margo is working on the plan. Agree once she has finished, so what you agree is what you read.');
    expect(agreeWait({ ...ready, turn: 'queued' })).toBe('Margo is about to work on the plan. Agree once she has finished, so what you agree is what you read.');
    // An answer wake armed is Margo about to work (A1): GC's view says
    // ready, but the version she draws from the answers is the one to agree.
    expect(agreeWait({ ...ready, answersWake: true })).toBe('Margo is about to read your answers and draw them into a new version. Agree that version once she has written it.');
    expect(agreeWait({ ...ready, answersWake: true })).toBe(AGREE_ANSWERS_WAKE_WORDS);
    expect(agreeWait({ ...ready, sameVersion: false, agree: { ready: false, words: 'A card waits.' } })).toBe('Reading the newest version…');
    expect(agreeWait({ ...ready, agree: { ready: false, words: 'Version 3 has no build plan yet: ask Margo to write one.' } })).toBe('Version 3 has no build plan yet: ask Margo to write one.');
    for (const words of [null, ' ']) {
      expect(agreeWait({ ...ready, agree: { ready: false, words } })).toBe('GC says this version can\'t be agreed yet, without saying why: ask Margo about it.');
    }
    expect(AGREE_FIRST_WORDS).toBe('This is a draft: agree the Blueprint first, then approve its build plan.');
  });

  it('finds the steps of How it works that build what a heist covers', () => {
    const doc = pantry();
    expect(heistSteps(doc, { covers: ['R1'] })).toEqual([{ id: 'save', title: 'It goes on the shared list' }]);
    expect(heistSteps(doc, { covers: ['R9'] })).toEqual([]);
    expect(heistSteps({ flow: null }, { covers: ['R1'] })).toEqual([]);
  });
});

describe('the sentence over Approve', () => {
  const plan = build(pantry());
  const what = (facts: BuildFacts, ticked: readonly string[], extra: Partial<ApproveWhat> = {}, copy = false): string =>
    approveSentence({ build: plan, effect: approvalEffect(facts, new Set(ticked), copy), repo: 'pantry-pal', mergedBy: 'owner', cancels: [], ...extra });
  const none = factsOf();
  const merged = factsOf({ 'shared-list': { handover: 'handed-over', merged: true } });
  const unmerged = factsOf({ 'shared-list': { handover: 'handed-over' } });

  it('says what goes to the minions now, that each comes back as a pull request for the owner to merge, then what goes once what it waits for is merged', () => {
    expect(what(none, ALL)).toBe('GC hands Shared list and Barcode scanning to the minions now. Each comes back as a pull request for you to merge. Quick add and 2 more go to the minions once what they wait for is merged.');
    expect(what(none, ['shared-list'])).toBe('GC hands Shared list to the minions now. It comes back as a pull request for you to merge.');
    expect(what(none, ['shared-list', 'live-updates'])).toBe('GC hands Shared list to the minions now. Each comes back as a pull request for you to merge. Live updates goes to the minions once what it waits for is merged.');
    // What it waits for is merged: the minions can take it now.
    expect(what(merged, ['live-updates'])).toBe('GC hands Live updates to the minions now. It comes back as a pull request for you to merge.');
    expect(what(unmerged, ['live-updates', 'offline-ticks'])).toBe('GC hands Live updates and Offline ticks over: they go to the minions once what they wait for is merged. Each comes back as a pull request for you to merge.');
    expect(what(none, [])).toBe('');
  });

  it('sets each heist\'s title apart in the sentence, so a long one reads as one name', () => {
    const long = 'Accounts with an emailed sign-in link and everything that goes with it';
    const plan: BuildPlan = { heists: [
      { key: 'a', title: long, goal: 'g', verify: 'v', covers: ['R1'], after: [], because: null },
      { key: 'b', title: 'B', goal: 'g', verify: 'v', covers: ['R1'], after: [], because: null },
      { key: 'c', title: 'C', goal: 'g', verify: 'v', covers: ['R1'], after: ['a'], because: null },
      { key: 'd', title: 'D', goal: 'g', verify: 'v', covers: ['R1'], after: ['b'], because: null },
    ] };
    const facts: BuildFacts = { build: plan, standing: new Map(), dropped: [], held: new Map() };
    const effect = approvalEffect(facts, new Set(['a', 'b', 'c', 'd']), false);
    const parts = approveSentenceParts({ build: plan, effect, repo: 'pantry-pal', mergedBy: 'owner', cancels: ['the old one'] });
    expect(parts.filter((part) => part.title).map((part) => part.text)).toEqual([long, 'B', 'C', 'D', 'the old one']);
    expect(parts.map((part) => part.text).join('')).toBe(approveSentence({ build: plan, effect, repo: 'pantry-pal', mergedBy: 'owner', cancels: ['the old one'] }));
    expect(parts.map((part) => part.text).join('')).toContain(`GC hands ${long} and B to the minions now.`);
  });

  it('says GC changes started work once its first version is merged, or at once when it is merged already', () => {
    const running = factsOf({ ...Object.fromEntries(ALL.map((key) => [key, { handover: 'handed-over' as const }])), 'shared-list': { handover: 'started', hasBase: true } });
    expect(what(running, ['shared-list'], { changes: ['shared-list'] })).toBe('GC changes Shared list once its first version is merged. It comes back as a pull request for you to merge.');
    const mergedBase = factsOf({ ...Object.fromEntries(ALL.map((key) => [key, { handover: 'handed-over' as const }])), 'shared-list': { handover: 'started', hasBase: true, baseMerged: true } });
    expect(what(mergedBase, ['shared-list'], { changes: ['shared-list'] })).toBe('GC changes Shared list now. It comes back as a pull request for you to merge.');
    // An amended conflict's change goes to its held minion now, whatever it waits for.
    const amended = factsOf({
      ...Object.fromEntries(ALL.map((key) => [key, { handover: 'handed-over' as const }])),
      'quick-add': { handover: 'started', hasBase: true, amend: true },
    });
    expect(what(amended, ['quick-add'], { changes: ['quick-add'], amended: ['quick-add'] }))
      .toBe('GC changes Quick add now. It comes back as a pull request for you to merge.');
    expect(what(amended, ['quick-add'], { changes: ['quick-add'] }))
      .toBe('GC changes Quick add once what it waits for is merged. It comes back as a pull request for you to merge.');
  });

  it('says in its own sentence that GC takes a dropped heist out of the repository, with the title set apart', () => {
    const dropped = factsOf(Object.fromEntries(ALL.map((key) => [key, { handover: 'handed-over' as const }])), new Map(), [{ key: 'sync', title: 'Sync', started: true, moves: [] }]);
    const effect = approvalEffect(dropped, new Set([takeOutHeistId('sync')]), false);
    const parts = approveSentenceParts({ build: plan, effect, repo: 'pantry-pal', mergedBy: 'owner', cancels: [], takeOuts: ['Sync'] });
    expect(parts.map((part) => part.text).join('')).toBe('GC takes Sync out of pantry-pal.');
    expect(parts.filter((part) => part.title).map((part) => part.text)).toEqual(['Sync']);
    expect(approveSentence({ build: plan, effect, repo: 'pantry-pal', mergedBy: 'owner', cancels: [], takeOuts: ['Sync'], changes: [] })).toBe('GC takes Sync out of pantry-pal.');
    // With handovers, the take-out keeps a sentence of its own.
    expect(approveSentence({ build: plan, effect: approvalEffect(factsOf(), new Set(['shared-list']), false), repo: 'pantry-pal', mergedBy: 'owner', cancels: [], takeOuts: ['Sync'] }))
      .toBe('GC hands Shared list to the minions now. It comes back as a pull request for you to merge. GC takes Sync out of pantry-pal.');
  });

  it('reads a change as now says (before: …), and cuts a long line at a word for a card', () => {
    expect(changeLine({ what: 'R3 now says', now: 'Adding takes one scan.', before: 'Adding takes typing.' }))
      .toBe('R3 now says Adding takes one scan. (before: Adding takes typing.)');
    expect(changeLine({ what: 'A new step: “Scan it”', now: 'You scan it.', before: null })).toBe('A new step: “Scan it”: You scan it.');
    expect(changeLine({ what: 'It no longer builds R3', now: null, before: 'Adding takes typing.' })).toBe('It no longer builds R3 (before: Adding takes typing.)');
    expect(changeLine({ what: 'The owner\'s note changed: read it in this plan', now: null, before: null })).toBe('The owner\'s note changed: read it in this plan');
    const long = 'One list on a small server that both phones open, each of you signs in once with an emailed link, and there is no password to remember anywhere.';
    const cut = cutAtWord(long, 60);
    expect(cut.endsWith('…')).toBe(true);
    expect(cut.length).toBeLessThanOrEqual(61);
    const word = cut.slice(0, -1);
    expect(long.startsWith(word)).toBe(true);
    expect(long[word.length]).toBe(' ');
    expect(cutAtWord('Short.', 60)).toBe('Short.');
  });

  it('says GC merges each once Perkins has passed it, where the repository merges by itself', () => {
    expect(what(none, ['shared-list'], { mergedBy: 'gc' })).toBe('GC hands Shared list to the minions now. It comes back as a pull request, and GC merges it once Perkins has passed it.');
  });

  it('never says a heist starts: one the minions can take may still wait for a free one', () => {
    for (const ticked of [ALL, ['shared-list'], ['shared-list', 'live-updates']]) expect(what(none, ticked)).not.toMatch(/\bstart/u);
  });

  it('says too the copy it puts in the repository, and what it cancels', () => {
    expect(what(factsOf(Object.fromEntries(ALL.map((key) => [key, { handover: 'handed-over' as const }]))), [], { cancels: ['Sync'] }, true))
      .toBe('GC puts this version of the Blueprint in pantry-pal. GC also cancels Sync, which this version no longer has.');
    expect(what(none, ['shared-list'], {}, true)).toBe('GC hands Shared list to the minions now. It comes back as a pull request for you to merge. GC also puts this version of the Blueprint in pantry-pal.');
    expect(ACCOUNT_NOTE).toBe('Building uses your own Claude or Pi account, as every heist does.');
  });
});

describe('links and GC\'s clauses', () => {
  it('links a heist\'s job on the BUILD page, and makes GC\'s clause a sentence', () => {
    expect(jobHref('job 7')).toBe('/?job=job%207');
    expect(sentenceOf('merged as version 1 read it; version 2\'s change is being built')).toBe('Merged as version 1 read it; version 2\'s change is being built.');
    expect(sentenceOf('It stopped.')).toBe('It stopped.');
    expect([sentenceOf(null), sentenceOf('  ')]).toEqual([null, null]);
  });
});

describe('the lines', () => {
  it('joins each heist to the heists that wait for it, from its right side to their left side, through the gap between', () => {
    const doc = pantry();
    const boxes = boxesOf(doc, () => 90);
    const lines = waitLines(build(doc), boxes);
    expect(lines.map((line) => `${line.from}>${line.to}`)).toEqual([
      'shared-list>quick-add', 'barcode-scanning>quick-add', 'shared-list>live-updates', 'live-updates>offline-ticks',
    ]);
    const box = new Map(boxes.map((entry) => [entry.key, entry]));
    for (const line of lines) {
      expect(line.points[0]!.x).toBe(box.get(line.from)!.right);
      expect(line.points.at(-1)!.x).toBe(box.get(line.to)!.left);
      // It turns only in the gap between the two columns.
      for (const point of line.points.slice(1, -1)) expect(point.x > box.get(line.from)!.right && point.x < box.get(line.to)!.left).toBe(true);
    }
    expect(crossings(lines, boxes)).toEqual([]);
    // Two lines turning in one gap each have a place of their own there.
    const turns = lines.filter((line) => line.points.length === 4).map((line) => line.points[1]!.x);
    expect(new Set(turns.slice(0, 3)).size).toBe(3);
  });

  it('leaves each card toward where the other end stands, so lines going the same way never cross and no two run along each other', () => {
    const doc = pantry();
    const lines = waitLines(build(doc), boxesOf(doc, () => 90));
    const pieces = lines.flatMap((line) => line.points.slice(1).map((point, index) => ({ line: `${line.from}>${line.to}`, a: line.points[index]!, b: point })));
    const along: string[] = [];
    const crossing: string[] = [];
    for (const [index, one] of pieces.entries()) {
      for (const other of pieces.slice(index + 1)) {
        if (one.line === other.line) continue;
        const flat = (piece: typeof one): boolean => piece.a.y === piece.b.y;
        if (flat(one) === flat(other)) {
          const [at1, at2, from1, to1, from2, to2] = flat(one)
            ? [one.a.y, other.a.y, one.a.x, one.b.x, other.a.x, other.b.x]
            : [one.a.x, other.a.x, one.a.y, one.b.y, other.a.y, other.b.y];
          if (at1 === at2 && Math.max(Math.min(from1, to1), Math.min(from2, to2)) < Math.min(Math.max(from1, to1), Math.max(from2, to2))) along.push(`${one.line} / ${other.line}`);
          continue;
        }
        const [h, v] = flat(one) ? [one, other] : [other, one];
        const x = v.a.x;
        const y = h.a.y;
        if (x > Math.min(h.a.x, h.b.x) && x < Math.max(h.a.x, h.b.x) && y > Math.min(v.a.y, v.b.y) && y < Math.max(v.a.y, v.b.y)) crossing.push(`${h.line} x ${v.line}`);
      }
    }
    expect(along).toEqual([]);
    // Barcode scanning's line up to Quick add has to cross Shared list's
    // down to Live updates; nothing else crosses.
    expect(crossing).toEqual(['barcode-scanning>quick-add x shared-list>live-updates']);
    // Shared list's line to Quick add, beside it, leaves above its line to
    // Live updates, below.
    const exit = (to: string): number => lines.find((line) => line.from === 'shared-list' && line.to === to)!.points[0]!.y;
    expect(exit('quick-add')).toBeLessThan(exit('live-updates'));
  });

  it('runs a line that passes a column under its lowest card, so it never crosses one, and two such lines never run along each other', () => {
    const plan: BuildPlan = { heists: [
      { key: 'a', title: 'A', goal: 'g', verify: 'v', covers: ['R1'], after: [], because: null },
      { key: 'b', title: 'B', goal: 'g', verify: 'v', covers: ['R1'], after: ['a'], because: 'x' },
      { key: 'c', title: 'C', goal: 'g', verify: 'v', covers: ['R1'], after: ['b', 'a'], because: 'x' },
      { key: 'd', title: 'D', goal: 'g', verify: 'v', covers: ['R1'], after: ['c', 'a', 'b'], because: 'x' },
    ] };
    const doc = { requirements: [{ id: 'R1', text: 'One.' }], build: plan } as unknown as BlueprintDocument;
    const boxes = boxesOf(doc, (key) => (key === 'b' ? 240 : 80));
    const lines = waitLines(plan, boxes);
    expect(crossings(lines, boxes)).toEqual([]);
    const under = lines.filter((line) => line.points.length === 6);
    expect(under.map((line) => `${line.from}>${line.to}`)).toEqual(['a>c', 'a>d', 'b>d']);
    // Each under the lowest card of the columns it passes (B's is 240 tall,
    // C's 80), and two passing the same column at depths of their own.
    const depths = under.map((line) => line.points[2]!.y);
    expect(depths).toEqual([30 + 240 + 14, 30 + 240 + 14 + 7, 30 + 80 + 14]);
    expect(linesBottom(lines)).toBe(Math.max(...depths));
  });

  it('never crosses a card with the largest build plan, whatever height each card is drawn', () => {
    const doc = parseBlueprintDocument(largestBuildDocument(), { previous: null, cards: [] });
    for (const seed of [1, 7, 31]) {
      const boxes = boxesOf(doc, (key, nth) => 70 + ((key.length * seed + nth * 13) % 90));
      const lines = waitLines(build(doc), boxes);
      expect(lines).toHaveLength(build(doc).heists.reduce((total, heist) => total + heist.after.length, 0));
      expect(crossings(lines, boxes)).toEqual([]);
    }
  });

  it('refuses by name a card standing before what it waits for, or one not drawn', () => {
    const doc = pantry();
    const boxes = boxesOf(doc, () => 90);
    expect(() => waitLines(build(doc), boxes.filter((entry) => entry.key !== 'quick-add'))).toThrow(/no card was drawn for quick-add/u);
    expect(() => waitLines(build(doc), boxes.map((entry) => (entry.key === 'offline-ticks' ? { ...entry, column: 0 } : entry)))).toThrow(/earlier column/u);
  });

  it('rounds each turn of a line, no more than half its shorter side', () => {
    expect(roundedPath([{ x: 0, y: 0 }, { x: 20, y: 0 }, { x: 20, y: 40 }, { x: 40, y: 40 }])).toBe('M0 0 L12 0 Q20 0 20 8 L20 32 Q20 40 28 40 L40 40');
    expect(roundedPath([{ x: 0, y: 0 }, { x: 6, y: 0 }, { x: 6, y: 40 }])).toBe('M0 0 L3 0 Q6 0 6 3 L6 40');
    expect(() => roundedPath([{ x: 0, y: 0 }])).toThrow(WavesError);
  });
});

describe('status colours', () => {
  it('gives a pull request waiting for the owner\'s merge its own tone (green, a chip to it), a failed or held heist coral, work under way yellow (GC merging it too), merged green', () => {
    expect(Object.keys(WAVE_TONES).sort()).toEqual([...HEIST_STATES].sort());
    expect([WAVE_TONES['ready-to-merge'], WAVE_TONES.failed, WAVE_TONES.held, WAVE_TONES.working, WAVE_TONES['with-perkins'], WAVE_TONES.merged, WAVE_TONES.merging, WAVE_TONES.planned])
      .toEqual(['you', 'stopped', 'stopped', 'work', 'perkins', 'done', 'work', 'quiet']);
  });

  it('shows a state this page doesn\'t know, or no words, as GC saying something it can\'t show: quiet, never green', () => {
    expect(statusLook({ state: 'merged', words: 'Merged' })).toEqual({ words: 'Merged', tone: 'done', known: true });
    expect(statusLook({ state: 'paused', words: 'Paused' })).toEqual({ words: UNKNOWN_WORDS, tone: 'quiet', known: false });
    expect(statusLook({ state: 'merged', words: ' ' })).toEqual({ words: UNKNOWN_WORDS, tone: 'quiet', known: false });
  });
});

describe('how long "Approved" stays', () => {
  const before = new Map<string, HeistState>([['a', 'planned'], ['b', 'planned'], ['c', 'failed'], ['d', 'working']]);
  const press = pressOf(['a', 'b'], before);
  const now = (entries: readonly (readonly [string, HeistState])[]): ReadonlyMap<string, HeistState> => new Map([...before, ...entries]);

  it('holds while what it handed over waits or is queued, or still reads as at the press', () => {
    expect(approvedStill(press, now([]), true)).not.toBeNull();
    const settled = approvedStill(press, now([['a', 'queued'], ['b', 'waiting']]), false);
    expect([...settled!.settled].sort()).toEqual(['a', 'b']);
    // Another heist moving on, or one that had stopped before, changes nothing it said.
    expect(approvedStill(settled!, now([['a', 'queued'], ['b', 'waiting'], ['d', 'merged']]), false)).not.toBeNull();
  });

  it('goes once a heist it handed over moves on, once one settled goes back to how it read, or once another heist stops', () => {
    expect(approvedStill(press, now([['a', 'working']]), true)).toBeNull();
    const settled = approvedStill(press, now([['a', 'queued']]), true)!;
    expect(approvedStill(settled, now([['a', 'planned']]), true)).toBeNull();
    expect(approvedStill(press, now([['d', 'failed']]), true)).toBeNull();
    expect(approvedStill(press, now([['d', 'held']]), true)).toBeNull();
    // A heist handed over again after it stopped: failed until the status hears of it, then queued, then failed again.
    const retry = pressOf(['c'], before);
    const queued = approvedStill(retry, now([]), true)!;
    expect(queued).not.toBeNull();
    expect(approvedStill(approvedStill(queued, now([['c', 'queued']]), true)!, now([['c', 'failed']]), true)).toBeNull();
  });

  it('with no status to read, holds only until GC\'s build view is read again: never an "Approved" that stays for ever', () => {
    expect(approvedStill(press, null, true)).toBe(press);
    expect(approvedStill(press, null, false)).toBeNull();
  });
});


describe('an unreadable status', () => {
  it('blocks Approve with the status words', () => {
    expect(approveWait({ planName: 'Pantry Pal', turn: 'idle', agreed: true, repo: 'pantry-pal', sameVersion: true, notesWaiting: [], unknown: false, unreadable: true, ticked: 5, tickable: 5, alsoDoes: true, refusal: null }))
      .toBe('GC can\'t tell how this build stands: ask Gru to look into it.');
  });
});
