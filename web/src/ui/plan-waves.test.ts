// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseBlueprintDocument, type BlueprintDocument } from '../../../src/plans/blueprint-doc.js';
import type { BuildStatus, HeistState } from '../../../src/plans/build-status-types.js';
import { PANTRY_AGREED, PANTRY_BUILD, exampleDocument, pantryPalDocument } from '../../mock/plan-examples.js';
import {
  PlanClientError,
  type PlanBlueprintJson,
  type PlanBuildApprovalJson,
  type PlanBuildApprovedJson,
  type PlanBuildApproveInput,
  type PlanBuildJson,
  type PlanHandover,
  type PlanRecordJson,
  type PlanViewQuestionJson,
} from '../lib/plan-client.js';
import type { BlueprintActions, BlueprintPartHandle, BlueprintView } from './plan-blueprint.js';
import { holdNoteForm, type NoteForm } from './plan-notes.js';
import { forgetWavesChoices, spendWavesProfileChoices, wavesProfileChoice, wavesPart } from './plan-waves.js';

/**
 * The waves view (#693 phase 3): the build plan as columns of heists,
 * Approve at the top with its sentence, ticks and refusals, what each heist
 * is now on its card, and a panel per heist.
 */

afterEach(() => {
  document.body.replaceChildren();
  forgetWavesChoices();
  vi.restoreAllMocks();
});

const plan: PlanRecordJson = { id: 'plan-0123456789ab', name: 'Pantry Pal', repo: 'pantry-pal', status: 'planning', blueprintRevision: 3, createdAt: 't', updatedAt: 't' };
const agreed: BlueprintDocument = exampleDocument(PANTRY_AGREED);
const KEYS = ['shared-list', 'barcode-scanning', 'quick-add', 'live-updates', 'offline-ticks'];

function revision(n: number, document: BlueprintDocument): PlanBlueprintJson {
  return { planId: plan.id, revision: n, createdAt: `2026-12-16T10:0${n}:00.000Z`, format: 2, document };
}

function card(key: string, question: string, status: 'open' | 'answered'): PlanViewQuestionJson {
  return {
    planId: plan.id, key, seq: key.length, status, cardRevision: 1,
    card: { kind: 'open', question, context: 'c', tag: null, options: [], recommendedOption: null, recommendation: null, keep: null },
    answer: status === 'answered' ? { kind: 'your-call' } : null, note: null, answeredBy: status === 'answered' ? 'owner' : null,
    askedAt: 't', answeredAt: status === 'answered' ? 't' : null, parkedAt: null, changedSinceBlueprint: false,
  };
}

/** What each heist is now, as the status function words it; `said` gives a
 * heist its own words (what it waits on). */
function status(states: Readonly<Record<string, HeistState>>, said: Readonly<Record<string, string>> = {}): BuildStatus {
  const words: Readonly<Record<HeistState, string>> = {
    planned: 'Not approved yet', waiting: 'Waiting on Shared list', queued: 'Queued for the next free minion', working: 'A minion is building it',
    'with-perkins': 'With Perkins', 'ready-to-merge': 'Ready for you to merge', merging: 'Passed: it is being merged', merged: 'Merged',
    failed: 'Failed: it ended without a pull request to merge', held: 'Held: Gru parked it: ask Gru why, or to start it again',
  };
  const heists = KEYS.map((key) => {
    const state = states[key] ?? 'planned';
    return {
      key, state, requirements: [], steps: [], words: said[key] ?? words[state], waitingOn: [], reason: state === 'failed' ? 'it ended without a pull request to merge' : state === 'held' ? 'Gru parked it: ask Gru why, or to start it again' : null,
      heldBy: state === 'held' ? 'gru' as const : null, jobId: null, prUrl: state === 'ready-to-merge' ? 'https://example.com/pantry-pal/pull/1' : null, revision: state === 'planned' ? null : 3,
      changed: null,
    };
  });
  const count = (state: HeistState): number => heists.filter((heist) => heist.state === state).length;
  return { heists, requirements: [], steps: [], summary: { total: 5, merged: count('merged'), ready: count('ready-to-merge'), failed: count('failed'), held: count('held'), started: heists.some((heist) => heist.state !== 'planned'), unreadable: false, approvable: false }, lines: [] };
}

const COPY = '.gru-command/plans/pantry-pal-01234567.md';
/** The approval's words, as the route says them. */
const APPROVED_WORDS = 'The build plan for Pantry Pal was approved. GC queued 5 heists: 2 can start now, 3 wait for others. A copy of the plan goes into the repository.';
const COPY_SENTENCE = 'GC also puts this version of the Blueprint in pantry-pal.';

/** GC's build view of version 3; `handovers`: how each heist stands, new by default. */
function buildView(input: Partial<PlanBuildJson> = {}, handovers: Readonly<Record<string, PlanHandover>> = {}, moves: Readonly<Record<string, readonly string[]>> = {}, changes: Readonly<Record<string, readonly { what: string; now: string | null; before: string | null }[]>> = {}): PlanBuildJson {
  return {
    planId: plan.id, revision: 3, shape: 'agreed', sha256: 'a'.repeat(64), repo: 'pantry-pal', holds: [], limits: [],
    heists: agreed.build!.heists.map((heist) => {
      const handover = handovers[heist.key] ?? 'new';
      const state = input.status?.heists.find((item) => item.key === heist.key)?.state;
      const merged = state === 'merged';
      const started = state === 'working' || state === 'with-perkins' || state === 'ready-to-merge' || state === 'merging' || state === 'merged';
      return {
        key: heist.key, title: heist.title, handover,
        entry: handover === 'new' ? null : { id: `e-${heist.key}`, state: 'admitted', job: merged ? 'merged' : null },
        base: handover !== 'new' && handover !== 'failed' && started ? { id: `b-${heist.key}`, job: merged ? 'merged' : null } : null,
        changes: changes[heist.key] ?? [],
        moves: moves[heist.key] ?? [],
      };
    }),
    dropped: [], blueprintFile: { path: COPY, current: false }, approvals: [], mergedBy: 'owner', notesWaiting: [], status: status({}), ...input,
  };
}

function approval(selected: readonly string[]): PlanBuildApprovalJson {
  return { approvalId: 'v3-1', planId: plan.id, revision: 3, sha256: 'a'.repeat(64), selected, moved: [], cancelled: [], blueprintFile: true, repo: 'pantry-pal', after: null, approvedAt: 't' };
}

const handedAll = Object.fromEntries(KEYS.map((key) => [key, 'handed-over' as const]));

interface Rig {
  readonly mount: HTMLElement;
  readonly part: BlueprintPartHandle;
  /** The plan left and opened again while the page stays open: a new part. */
  reopen(input?: Partial<BlueprintView>): void;
  readonly actions: BlueprintActions & { readonly approveBuild: ReturnType<typeof vi.fn>; readonly say: ReturnType<typeof vi.fn>; readonly openDeckAt: ReturnType<typeof vi.fn>; readonly readBuildAgain: ReturnType<typeof vi.fn> };
  readonly showStep: ReturnType<typeof vi.fn>;
  draw(input?: Partial<BlueprintView>): void;
  $<T extends HTMLElement = HTMLElement>(selector: string): T;
  $$(selector: string): HTMLElement[];
  text(selector: string): readonly string[];
  settle(): Promise<void>;
}

function rig(): Rig {
  const mount = document.createElement('section');
  document.body.append(mount);
  const actions = {
    keep: vi.fn(async () => undefined),
    star: vi.fn(async () => undefined),
    say: vi.fn(async () => undefined),
    revisions: vi.fn(async () => []),
    revision: vi.fn(async () => { throw new Error('not read in these tests'); }),
    openDeckAt: vi.fn(),
    addNote: vi.fn(async () => undefined),
    changeNote: vi.fn(async () => undefined),
    withdrawNote: vi.fn(async () => undefined),
    sendNotes: vi.fn(async () => undefined),
    reopenNote: vi.fn(async () => undefined),
    readBuildAgain: vi.fn(),
    approveBuild: vi.fn(async (input: PlanBuildApproveInput): Promise<PlanBuildApprovedJson> => ({
      approval: approval(input.selected),
      handedOver: input.selected.map((key, index) => ({ key, title: agreed.build!.heists.find((heist) => heist.key === key)!.title, entryId: `e${index}`, state: 'queued' })),
      cancelled: [], again: false, words: APPROVED_WORDS,
    })),
  };
  const showStep = vi.fn(() => true);
  let part = wavesPart(mount);
  let last: BlueprintView = {
    plan, blueprint: revision(3, agreed), questions: [card('data-storage', 'Where does the list live?', 'answered'), card('sign-in', 'How do you two sign in?', 'answered')],
    marks: [], notes: [], actions, build: buildView(), turn: 'idle', showStep,
  };
  return {
    mount, actions, showStep,
    get part(): BlueprintPartHandle {
      return part;
    },
    reopen(input = {}): void {
      part.dispose();
      mount.replaceChildren();
      part = wavesPart(mount);
      last = { ...last, ...input };
      part.update(last);
    },
    draw(input = {}): void {
      last = { ...last, ...input };
      part.update(last);
    },
    $: <T extends HTMLElement = HTMLElement>(selector: string): T => {
      const found = document.querySelector<T>(selector);
      if (found === null) throw new Error(`nothing matches ${selector}`);
      return found;
    },
    $$: (selector) => [...document.querySelectorAll<HTMLElement>(selector)],
    text: (selector) => [...document.querySelectorAll<HTMLElement>(selector)].map((node) => node.textContent ?? ''),
    settle: async () => {
      for (let turn = 0; turn < 5; turn += 1) await Promise.resolve();
    },
  };
}

describe('the waves', () => {
  it('stands each heist in its column, First, Then and Last, with what it builds in the requirements\' words and why it waits', () => {
    const r = rig();
    r.draw();
    expect(r.text('.plan-waves__col-head')).toEqual(['First2 at the same time', 'Then2 at the same time', 'Last']);
    expect(r.$$('.plan-waves__card').map((node) => node.dataset['key'])).toEqual(['shared-list', 'barcode-scanning', 'quick-add', 'live-updates', 'offline-ticks']);
    const quick = r.$('.plan-waves__card[data-key="quick-add"]');
    expect(quick.querySelector('.plan-waves__open')?.textContent).toBe('Quick add');
    expect(quick.querySelector('.plan-waves__build')?.textContent).toBe('R3 Adding something takes one scan or a few typed letters.');
    expect(quick.querySelector('.plan-waves__after')?.textContent).toBe('After Shared list and Barcode scanning are merged, because it puts what you scan on the shared list.');
    expect(r.$('.plan-waves__card[data-key="shared-list"]').querySelector('.plan-waves__after')).toBeNull();
    // The card's button is its title; what the heist is now is heard first,
    // then what it builds and why it waits.
    const open = quick.querySelector<HTMLElement>('.plan-waves__open')!;
    const described = open.getAttribute('aria-describedby')!.split(' ').map((id) => document.getElementById(id)?.textContent ?? '');
    // The title's description says what it builds and why it waits; the
    // tick is a checkbox of its own, heard with its state.
    expect(described.join(' ')).toContain('After Shared list and Barcode scanning');
    expect(described.join(' ')).not.toContain('Build it');
    expect(r.$('.plan-waves__frame').getAttribute('role')).toBe('region');
  });

  it('draws nothing for a version with no build plan', () => {
    const r = rig();
    r.draw({ blueprint: revision(3, parseBlueprintDocument(pantryPalDocument(), { previous: null, cards: [{ key: 'data-storage', status: 'open' }, { key: 'sign-in', status: 'open' }] })) });
    expect(r.mount.querySelector('.plan-waves')?.children).toHaveLength(0);
  });
});

describe('Approve', () => {
  it('says in one sentence what GC does, and approves every heist ticked, bound to the version read', async () => {
    const r = rig();
    r.draw();
    expect(r.text('.plan-waves__lead')).toEqual(['Approve the build plan']);
    // What goes to the minions now, that each comes back as a pull request
    // for the owner to merge, then what waits; and whose account builds it.
    expect(r.text('.plan-waves__sentence')).toEqual([`GC hands Shared list and Barcode scanning to the minions now. Each comes back as a pull request for you to merge. Quick add and 2 more go to the minions once what they wait for is merged. ${COPY_SENTENCE}`]);
    expect(r.text('.plan-waves__account')).toEqual(['Building uses your own Claude or Pi account, as every heist does.']);
    // With GC merging for this repository (#712), the sentence says GC merges.
    r.draw({ build: { ...buildView(), mergedBy: 'gc' } });
    expect(r.text('.plan-waves__sentence')[0]).toContain('Each comes back as a pull request, and GC merges it once Perkins has passed it.');
    // Each heist's title is set apart in the sentence.
    expect(r.text('.plan-waves__sentence b').slice(0, 3)).toEqual(['Shared list', 'Barcode scanning', 'Quick add']);
    r.draw({ build: buildView() });
    expect(r.$$('.plan-waves__tick-box').map((box) => (box as HTMLInputElement).checked)).toEqual([true, true, true, true, true]);
    // The Blueprint's copy goes in too, on by default, its place shown.
    expect([r.$<HTMLInputElement>('.plan-waves__copy-box').checked, r.$('.plan-waves__copy-tick').textContent, r.$('.plan-waves__path').textContent])
      .toEqual([true, 'Put the Blueprint in pantry-pal too', `at ${COPY}, for the minions and for you to read there. Anyone who can see the repository can read it.`]);
    expect(r.$('.plan-waves__approve').classList.contains('is-ready')).toBe(true);
    const go = r.$<HTMLButtonElement>('.plan-waves__go');
    expect([go.textContent, go.getAttribute('aria-disabled')]).toEqual(['Approve', null]);
    const seen: Element[] = [];
    const scroll = vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(function (this: HTMLElement) { seen.push(this); });
    go.focus();
    go.click();
    await r.settle();
    expect(r.actions.approveBuild).toHaveBeenCalledWith({ revision: 3, sha256: 'a'.repeat(64), selected: KEYS, blueprintFile: true });
    // GC's own words for what it did, brought whole into sight (review
    // 2026-12-19: drawn over the waves, their first line was under the
    // chapter's top); Approve, still drawn until the read, keeps the focus.
    expect(r.text('.plan-waves__approved')).toEqual([APPROVED_WORDS]);
    expect([document.activeElement === r.$('.plan-waves__go'), seen.at(-1) === r.$('.plan-waves__approved'), scroll.mock.lastCall?.[0]])
      .toEqual([true, true, expect.objectContaining({ block: 'nearest' })]);
    // The read after it: Approve went with the last heists, so the words
    // take the focus (not the heading), in sight above the waves.
    seen.length = 0;
    go.focus();
    r.draw({ build: buildView({ approvals: [approval(KEYS)], blueprintFile: { path: COPY, current: true }, status: status({}) }, handedAll) });
    expect([r.$$('.plan-waves__go').length, document.activeElement === r.$('.plan-waves__approved'), seen.at(-1) === r.$('.plan-waves__approved')]).toEqual([0, true, true]);
    scroll.mockRestore();
  });

  it('gives the focus to GC\'s words when a read while GC answers draws Approve away and the focus onto the heading', async () => {
    const r = rig();
    r.draw();
    let answer: (value: { words: string; handedOver: { key: string }[] }) => void = () => {};
    r.actions.approveBuild.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    const go = r.$<HTMLButtonElement>('.plan-waves__go');
    go.focus();
    go.click();
    // The read lands first: every heist handed over, no Approve.
    r.draw({ build: buildView({ approvals: [approval(KEYS)], blueprintFile: { path: COPY, current: true }, status: status({}) }, handedAll) });
    expect(document.activeElement).toBe(r.$('[data-focus="head"]'));
    answer({ words: APPROVED_WORDS, handedOver: KEYS.map((key) => ({ key })) });
    await r.settle();
    expect(document.activeElement).toBe(r.$('.plan-waves__approved'));
  });

  it('leaves out what waits on a heist the owner unticks, and says so before they press', async () => {
    const r = rig();
    r.draw();
    const box = (key: string): HTMLInputElement => r.$<HTMLInputElement>(`.plan-waves__card[data-key="${key}"] .plan-waves__tick-box`);
    // "Build it", never "now": Quick add waits, and its column and reason say when.
    expect([r.$('.plan-waves__card[data-key="quick-add"] .plan-waves__tick').textContent, box('quick-add').getAttribute('aria-label')]).toEqual(['Build it', 'Build Quick add']);
    box('shared-list').checked = false;
    box('shared-list').dispatchEvent(new Event('change'));
    expect(KEYS.map((key) => box(key).checked)).toEqual([false, true, false, false, false]);
    expect(r.text('.plan-waves__left li')).toEqual(['Shared list waits for a later approval, and so do Quick add, Live updates and Offline ticks: they wait for it.']);
    expect(r.text('.plan-waves__sentence')).toEqual([`GC hands Barcode scanning to the minions now. It comes back as a pull request for you to merge. ${COPY_SENTENCE}`]);
    expect(r.$('.plan-waves__go').textContent).toBe('Approve 1 of 5');
    // Ticking what waits ticks what it waits for.
    box('offline-ticks').checked = true;
    box('offline-ticks').dispatchEvent(new Event('change'));
    expect(KEYS.map((key) => box(key).checked)).toEqual([true, true, false, true, true]);
    expect(r.text('.plan-waves__left li')).toEqual(['Quick add waits for a later approval.']);
    // The focus stays on the tick the owner used.
    box('offline-ticks').focus();
    box('offline-ticks').checked = false;
    box('offline-ticks').dispatchEvent(new Event('change'));
    expect((document.activeElement as HTMLElement).dataset['focus']).toBe('tick:offline-ticks');
    r.$('.plan-waves__go').click();
    await r.settle();
    expect(r.actions.approveBuild).toHaveBeenCalledWith({ revision: 3, sha256: 'a'.repeat(64), selected: ['shared-list', 'barcode-scanning', 'live-updates'], blueprintFile: true });
  });

  it('says why it waits while Margo works, with no repository, on a draft, and with nothing ticked, and sends nothing', () => {
    const r = rig();
    const why = (): readonly [string | null, string] => [r.$('.plan-waves__go').getAttribute('aria-disabled'), r.$('.plan-waves__why-wait').textContent ?? ''];
    r.draw({ turn: 'thinking' });
    expect(why()).toEqual(['true', 'Margo is working on the plan. Approve once she has finished, so what you approve is what you read.']);
    expect(r.$('.plan-waves__go').getAttribute('aria-describedby')).toBe('plan-waves-wait');
    r.$('.plan-waves__go').click();
    expect(r.actions.approveBuild).not.toHaveBeenCalled();
    r.draw({ turn: 'queued' });
    expect(why()[1]).toBe('Margo is about to work on the plan. Approve once she has finished, so what you approve is what you read.');
    r.draw({ turn: 'idle', build: buildView({ repo: null }) });
    expect(why()[1]).toBe("Pantry Pal has no repository yet, so its build can't start.");
    expect(r.text('.plan-waves__sentence')).toEqual(['']);
    r.draw({ build: buildView({ revision: 2 }) });
    expect(why()[1]).toBe('Reading the newest version…');
    r.draw({ build: buildView() });
    for (const box of r.$$('.plan-waves__tick-box') as HTMLInputElement[]) {
      if (!box.checked) continue;
      box.checked = false;
      box.dispatchEvent(new Event('change'));
    }
    // Nothing ticked, the copy still goes in: Approve does that.
    expect([why()[0], r.$('.plan-waves__go').textContent, r.text('.plan-waves__sentence')]).toEqual([null, 'Approve', [COPY_SENTENCE.replace('GC also puts', 'GC puts')]]);
    const copy = r.$<HTMLInputElement>('.plan-waves__copy-box');
    copy.checked = false;
    copy.dispatchEvent(new Event('change'));
    expect(why()).toEqual(['true', 'Tick at least one heist to approve it.']);
    r.$('.plan-waves__go').click();
    expect(r.actions.approveBuild).not.toHaveBeenCalled();
  });

  it('waits while a note the owner sent waits for Margo, in GC\'s words, with a way to the note, and sends nothing', () => {
    const r = rig();
    const showNote = vi.fn(() => true);
    const notes = [{ id: 'N2', on: 'the heist "quick-add" of the build plan' }];
    r.draw({ build: buildView({ notesWaiting: notes }), showNote });
    expect([r.$('.plan-waves__go').getAttribute('aria-disabled'), r.$('.plan-waves__why-wait').textContent]).toEqual(['true', 'Margo has not closed your note N2 on the heist "quick-add" of the build plan yet: approve once she has, so the plan you approve takes it in.']);
    r.$('.plan-waves__go').click();
    expect(r.actions.approveBuild).not.toHaveBeenCalled();
    r.$('[data-focus="to-notes"]').click();
    expect([r.$('[data-focus="to-notes"]').textContent, showNote.mock.calls]).toEqual(['Go to your note', [['N2']]]);
    r.draw({ build: buildView({ notesWaiting: [...notes, { id: 'N3', on: 'What it is' }] }) });
    expect(r.$('[data-focus="to-notes"]').textContent).toBe('Go to your notes');
    // Margo's turn comes first, as GC refuses it first: no way to the notes then.
    r.draw({ turn: 'thinking' });
    expect(r.$$('[data-focus="to-notes"]')).toEqual([]);
    // Closed, Approve goes again; from a GC that does not say, none wait.
    r.draw({ turn: 'idle', build: buildView({ notesWaiting: [] }) });
    expect([r.$('.plan-waves__go').getAttribute('aria-disabled'), r.$$('[data-focus="to-notes"]')]).toEqual([null, []]);
    r.draw({ build: buildView() });
    expect(r.$('.plan-waves__go').getAttribute('aria-disabled')).toBeNull();
  });

  it('holds back what an open question holds, says why on its card and above, and leads to the card in the deck', () => {
    const r = rig();
    const drafting = parseBlueprintDocument({ ...pantryPalDocument(), build: PANTRY_BUILD }, { previous: null, cards: [{ key: 'data-storage', status: 'open' }, { key: 'sign-in', status: 'open' }] });
    r.draw({ blueprint: revision(3, drafting), questions: [card('data-storage', 'Where does the list live?', 'open'), card('sign-in', 'How do you two sign in?', 'open')], build: buildView({ shape: 'drafting' }) });
    expect(r.text('.plan-waves__hold-words')).toEqual([
      '“Where does the list live?” waits for your answer. Margo isn\'t sure yet how “It goes on the shared list” works, so it holds Shared list.',
      '“How do you two sign in?” waits for your answer. Margo isn\'t sure yet how “You add oat milk” works, so it holds Barcode scanning and Quick add.',
    ]);
    expect(r.text('.plan-waves__row')).toEqual([
      'Waits on your answer.', 'Waits on your answer.', 'Waits on your answer.',
      'Waits for Shared list, which waits on your answer.', 'Waits for Shared list, which waits on your answer.',
    ]);
    expect(r.$('.plan-waves__why-wait').textContent).toBe('This is a draft: agree the Blueprint with Margo first, then approve its build plan.');
    r.$('[data-focus="answer:sign-in"]').click();
    expect(r.actions.openDeckAt).toHaveBeenCalledWith('sign-in');
  });

  it('leads from an answer newer than this version to the answer in Decisions (owner ruling 2026-12-19)', () => {
    const r = rig();
    const showDecision = vi.fn((_key: string) => true);
    const drafting = parseBlueprintDocument({ ...pantryPalDocument(), build: PANTRY_BUILD }, { previous: null, cards: [{ key: 'data-storage', status: 'open' }, { key: 'sign-in', status: 'open' }] });
    const newer = { ...card('data-storage', 'Where does the list live?', 'answered'), changedSinceBlueprint: true };
    r.draw({ blueprint: revision(3, drafting), questions: [newer, card('sign-in', 'How do you two sign in?', 'open')], build: buildView({ shape: 'drafting' }), showDecision });
    expect(r.text('.plan-waves__hold-words')[0]).toBe('Your answer to “Where does the list live?” is newer than this version. “It goes on the shared list” was drawn without it, so it holds Shared list until Margo redraws it.');
    expect(r.$$('.plan-waves__hold[data-key="data-storage"] button').map((node) => node.textContent)).toEqual(['See your answer']);
    r.$('[data-focus="answered:data-storage"]').click();
    expect(showDecision.mock.calls).toEqual([['data-storage']]);
    // With no Decisions to show it in, no link.
    r.draw({ showDecision: undefined });
    expect(r.$$('.plan-waves__hold[data-key="data-storage"] button')).toEqual([]);
  });
});

describe('Agree the Blueprint (#808)', () => {
  const draft: BlueprintDocument = { ...agreed, shape: 'drafting' };
  /** The waves of a draft at version 3, GC's view saying whether it can be
   * agreed, on a page that can press it. */
  const drafted = (agree: PlanBuildJson['agree'], more: Partial<BlueprintView> = {}) => {
    const r = rig();
    const agreeBlueprint = vi.fn(async (input: { revision: number; sha256: string }) => ({ revision: input.revision + 1 }));
    r.draw({ blueprint: revision(3, draft), build: buildView({ shape: 'drafting', ...(agree === undefined ? {} : { agree }) }), actions: { ...r.actions, agreeBlueprint }, ...more });
    return { r, agreeBlueprint };
  };
  const agreeButton = (r: Rig): HTMLButtonElement => r.$<HTMLButtonElement>('[data-focus="agree"]');

  it('offers Agree first in the Approve box when GC says the draft can be agreed: Approve beside it waits, one line says agree first, then approve', () => {
    const { r } = drafted({ ready: true, words: null });
    const row = r.$('.plan-waves__approve .plan-waves__go-row');
    expect([...row.querySelectorAll('button')].map((node) => [node.textContent, node.getAttribute('aria-disabled')])).toEqual([['Agree the Blueprint', null], ['Approve', 'true']]);
    expect(r.$('.plan-waves__why-wait').textContent).toBe('This is a draft: agree the Blueprint first, then approve its build plan.');
    expect([agreeButton(r).getAttribute('aria-describedby'), r.$('[data-focus="approve"]').getAttribute('aria-describedby')]).toEqual(['plan-waves-wait', 'plan-waves-wait']);
  });

  it('turns Agree off with GC\'s words under it when the draft can\'t be agreed, and with the page\'s own while Margo works or the newest version is read', () => {
    const words = 'Margo has not closed your note N1 on R1 yet: agree the Blueprint once she has, so what you agree takes it in.';
    const showNote = vi.fn((_id: string) => true);
    const { r, agreeBlueprint } = drafted({ ready: false, words }, { showNote });
    r.draw({ build: buildView({ shape: 'drafting', agree: { ready: false, words }, notesWaiting: [{ id: 'N1', on: 'R1' }] }) });
    expect([agreeButton(r).getAttribute('aria-disabled'), r.$('.plan-waves__why-wait').textContent]).toEqual(['true', words]);
    agreeButton(r).click();
    expect(agreeBlueprint).not.toHaveBeenCalled();
    // The note GC's words are about: one way to it (Approve's own waits on
    // the draft, never on the note, so it adds none).
    expect(r.$$('[data-focus="to-notes"]')).toHaveLength(1);
    r.$('[data-focus="to-notes"]').click();
    expect(showNote).toHaveBeenCalledWith('N1');
    // No words from GC: said plainly, never an empty line.
    r.draw({ build: buildView({ shape: 'drafting', agree: { ready: false, words: null } }) });
    expect(r.$('.plan-waves__why-wait').textContent).toBe('GC says this version can\'t be agreed yet, without saying why: ask Margo about it.');
    r.draw({ build: buildView({ shape: 'drafting', agree: { ready: true, words: null } }), turn: 'thinking' });
    expect([agreeButton(r).getAttribute('aria-disabled'), r.$('.plan-waves__why-wait').textContent]).toEqual(['true', 'Margo is working on the plan. Agree once she has finished, so what you agree is what you read.']);
    r.draw({ turn: 'queued' });
    expect(r.$('.plan-waves__why-wait').textContent).toBe('Margo is about to work on the plan. Agree once she has finished, so what you agree is what you read.');
    r.draw({ turn: 'idle', build: buildView({ shape: 'drafting', revision: 2, agree: { ready: true, words: null } }) });
    expect([agreeButton(r).getAttribute('aria-disabled'), r.$('.plan-waves__why-wait').textContent]).toEqual(['true', 'Reading the newest version…']);
  });

  it('waits while Margo is about to read the owner\'s answers, and leaves another plan\'s turn to GC: the press refused in GC\'s words, the button still there to press (A1)', async () => {
    const { r, agreeBlueprint } = drafted({ ready: true, words: null }, { answersWake: true });
    expect([agreeButton(r).getAttribute('aria-disabled'), r.$('.plan-waves__why-wait').textContent]).toEqual(['true', 'Margo is about to read your answers and draw them into a new version. Agree that version once she has written it.']);
    agreeButton(r).click();
    expect(agreeBlueprint).not.toHaveBeenCalled();
    // The wake went with no new version (nothing to draw): Agree is live.
    r.draw({ answersWake: false });
    expect([agreeButton(r).getAttribute('aria-disabled'), r.$('.plan-waves__why-wait').textContent]).toEqual([null, 'This is a draft: agree the Blueprint first, then approve its build plan.']);
    // Margo at work on another plan: GC refuses the press, in its words.
    const busy = 'Margo is working on Garden right now. Agree once she has finished, so the Blueprint you agree is the one you read.';
    agreeBlueprint.mockRejectedValueOnce(new PlanClientError('planner_working', busy, 409));
    agreeButton(r).click();
    await r.settle();
    expect([r.$('.plan-waves__agree-refused').textContent, agreeButton(r).getAttribute('aria-disabled'), agreeButton(r).textContent]).toEqual([busy, null, 'Agree the Blueprint']);
    agreeButton(r).click();
    await r.settle();
    expect(agreeBlueprint).toHaveBeenCalledTimes(2);
  });

  it('agrees the version read once, says so while it goes, and leaves Approve live in the same box with the focus on it', async () => {
    const { r, agreeBlueprint } = drafted({ ready: true, words: null });
    let answer: () => void = () => undefined;
    agreeBlueprint.mockImplementationOnce((input) => new Promise((resolve) => {
      answer = () => {
        // GC wrote version 4, agreed, and the page read it before answering.
        r.draw({ blueprint: revision(4, agreed), build: buildView({ revision: 4, agree: null }) });
        resolve({ revision: input.revision + 1 });
      };
    }));
    agreeButton(r).focus();
    agreeButton(r).click();
    expect(agreeBlueprint.mock.calls).toEqual([[{ revision: 3, sha256: 'a'.repeat(64) }]]);
    expect([agreeButton(r).textContent, agreeButton(r).getAttribute('aria-disabled'), document.activeElement === agreeButton(r)]).toEqual(['Agreeing…', 'true', true]);
    agreeButton(r).click();
    expect(agreeBlueprint).toHaveBeenCalledTimes(1);
    answer();
    await r.settle();
    const approve = r.$('[data-focus="approve"]');
    expect([r.$$('[data-focus="agree"]'), approve.textContent, approve.getAttribute('aria-disabled'), document.activeElement === approve]).toEqual([[], 'Approve', null, true]);
    expect(r.$('.plan-waves__approve').classList.contains('is-ready')).toBe(true);
  });

  it('shows a refused press in GC\'s words where the button is, keeps the button to press again, and drops the words once what they were about moves on', async () => {
    const { r, agreeBlueprint } = drafted({ ready: true, words: null });
    agreeBlueprint.mockRejectedValueOnce(new PlanClientError('build_stale', 'Margo wrote version 4 after version 3, the one you read. Read version 4, then agree it.', 409, { revision: 4 }));
    agreeButton(r).click();
    await r.settle();
    const refused = r.$('.plan-waves__agree-refused');
    expect([refused.getAttribute('role'), refused.textContent, agreeButton(r).getAttribute('aria-disabled'), agreeButton(r).textContent]).toEqual(['alert', 'Margo wrote version 4 after version 3, the one you read. Read version 4, then agree it.', null, 'Agree the Blueprint']);
    // No answer at all: said as that, never the browser's words.
    agreeBlueprint.mockRejectedValueOnce(new PlanClientError('plan_unreachable', 'TypeError: Failed to fetch'));
    agreeButton(r).click();
    await r.settle();
    expect(r.$('.plan-waves__agree-refused').textContent).toBe('GC did not answer, so this page can\'t tell whether the Blueprint was agreed. Check the connection, then press Agree the Blueprint again: agreeing twice writes it once.');
    // The newest version read: the words were about the one before.
    r.draw({ blueprint: revision(4, draft), build: buildView({ shape: 'drafting', revision: 4, agree: { ready: true, words: null } }) });
    expect(r.$$('.plan-waves__agree-refused')).toEqual([]);
  });

  it('says a refused press once when GC\'s view, read again, gives the same sentence: in the refusal, which then describes the buttons', async () => {
    const { r, agreeBlueprint } = drafted({ ready: true, words: null });
    const words = '“Who shops?” waits for your answer: answer it, then agree the Blueprint.';
    agreeBlueprint.mockImplementationOnce(async () => {
      // Margo asked a card since: the page reads the plan again before the refusal comes back.
      r.draw({ build: buildView({ shape: 'drafting', agree: { ready: false, words } }) });
      throw new PlanClientError('agree_cards_waiting', words, 409);
    });
    agreeButton(r).click();
    await r.settle();
    const box = r.$('.plan-waves__approve');
    expect(box.textContent!.split(words).length - 1).toBe(1);
    expect([r.$('.plan-waves__agree-refused').textContent, r.$('.plan-waves__why-wait').textContent]).toEqual([words, '']);
    expect([agreeButton(r).getAttribute('aria-describedby'), r.$('[data-focus="approve"]').getAttribute('aria-describedby'), r.$('.plan-waves__agree-refused').id])
      .toEqual(['plan-waves-agree-refused', 'plan-waves-agree-refused', 'plan-waves-agree-refused']);
    // Other words than the line's: both said, each where it belongs.
    r.draw({ build: buildView({ shape: 'drafting', agree: { ready: false, words: 'Margo has not closed your note N1 on R1 yet: agree once she has, so the Blueprint you agree takes it in.' } }) });
    expect(r.$$('.plan-waves__agree-refused')).toEqual([]);
  });

  it('looks as it did for a GC from before the press, an agreed version or a page that cannot press it', () => {
    const old = drafted(undefined);
    expect([old.r.$$('[data-focus="agree"]'), old.r.$('.plan-waves__why-wait').textContent]).toEqual([[], 'This is a draft: agree the Blueprint with Margo first, then approve its build plan.']);
    document.body.replaceChildren();
    const r = rig();
    r.draw({ blueprint: revision(3, draft), build: buildView({ shape: 'drafting', agree: { ready: true, words: null } }) });
    expect(r.$$('[data-focus="agree"]')).toEqual([]);
    r.draw({ blueprint: revision(3, agreed), build: buildView({ agree: null }), actions: { ...r.actions, agreeBlueprint: vi.fn() } });
    expect(r.$$('[data-focus="agree"]')).toEqual([]);
  });

  it('puts Agree\'s box in view on the way there, whichever box holds it; for Approve only the big box, as before, never the copy-only line', () => {
    const seen: Element[] = [];
    vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(function (this: HTMLElement) { seen.push(this); });
    const { r } = drafted({ ready: true, words: null });
    expect(r.part.showApprove!()).toBe(true);
    expect([seen.at(-1) === r.$('.plan-waves__approve'), document.activeElement === agreeButton(r)]).toEqual([true, true]);
    // A draft with nothing to approve: Agree's own quiet box.
    r.draw({ build: buildView({ shape: 'drafting', agree: { ready: true, words: null }, approvals: [approval(KEYS)], blueprintFile: { path: COPY, current: true } }, handedAll) });
    seen.length = 0;
    expect(r.part.showApprove!()).toBe(true);
    expect([seen.at(-1) === r.$('.plan-waves__agree-only'), document.activeElement === agreeButton(r)]).toEqual([true, true]);
    // An agreed version with only the copy left: focused, not scrolled, as before #808.
    r.draw({ blueprint: revision(3, agreed), build: buildView({ approvals: [{ ...approval(KEYS), blueprintFile: false }], status: status({}), agree: null }, handedAll) });
    seen.length = 0;
    expect(r.part.showApprove!()).toBe(true);
    expect([seen, document.activeElement === r.$('.plan-waves__copy-go')]).toEqual([[], true]);
  });

  it('offers Agree on its own when nothing in the draft waits to be approved', () => {
    const { r } = drafted(undefined);
    r.draw({ build: buildView({ shape: 'drafting', agree: { ready: true, words: null }, approvals: [approval(KEYS)], blueprintFile: { path: COPY, current: true } }, handedAll) });
    expect(r.$$('.plan-waves__approve')).toEqual([]);
    const box = r.$('.plan-waves__agree-only');
    expect([box.querySelector('.plan-waves__copy-line')?.textContent, [...box.querySelectorAll('button')].map((node) => node.textContent)])
      .toEqual(['Nothing in this version waits to be approved. It is a draft: agree the Blueprint once it says what you want.', ['Agree the Blueprint']]);
  });
});

describe('lent to FOR YOU (owner ruling 2026-12-19, option A)', () => {
  it('moves the waves under FOR YOU\'s row with Approve focused, leaves a line saying where they are, and puts them back', async () => {
    const r = rig();
    r.draw();
    const root = r.$('.plan-waves__go').closest<HTMLElement>('.plan-waves')!;
    const host = document.createElement('div');
    document.body.prepend(host);
    expect(r.part.lend!(host)).toBe(true);
    expect([host.contains(root), r.mount.textContent, document.activeElement === r.$('.plan-waves__go')]).toEqual([
      true, 'The build plan is open under FOR YOU, at the top of the page.', true,
    ]);
    // A read draws the lent waves where they are; Approve still works there.
    r.draw();
    expect(host.contains(r.$('.plan-waves__go'))).toBe(true);
    r.$<HTMLButtonElement>('.plan-waves__go').click();
    await r.settle();
    expect(r.actions.approveBuild).toHaveBeenCalledTimes(1);
    // Taken back: the chapter has them again, and the host is empty.
    expect(r.part.lend!(null)).toBe(true);
    expect([r.mount.contains(root), host.childElementCount, r.part.lend!(null)]).toEqual([true, 0, false]);
    // A version with no build plan lends nothing.
    r.draw({ blueprint: revision(3, { ...agreed, build: null } as never) });
    expect(r.part.lend!(host)).toBe(false);
  });

  it('takes its lent root out of the band when the plan is left', () => {
    const r = rig();
    r.draw();
    const host = document.createElement('div');
    document.body.prepend(host);
    r.part.lend!(host);
    r.part.dispose();
    expect(host.childElementCount).toBe(0);
  });
});

describe('a decision board hold (#745)', () => {
  it('shows the board hold in coral with Open board, and leaves its gated heists without a tick', () => {
    const r = rig();
    const boardQuestion: PlanViewQuestionJson = {
      ...card('board-layout', 'How should the pantry look?', 'open'),
      card: {
        kind: 'options', question: 'How should the pantry look?', context: 'c', tag: null,
        options: [{ id: 'list', label: 'A list', consequence: 'One row.' }, { id: 'grid', label: 'A grid', consequence: 'Cards.' }],
        recommendedOption: 'list', recommendation: 'A list.', keep: null, board: { releases: ['shared-list'] },
      },
    };
    r.draw({ questions: [boardQuestion] });
    expect(r.text('.plan-waves__hold-words')).toEqual([
      '“How should the pantry look?” waits for your choice. Choose an option on the board to release Shared list.',
    ]);
    expect(r.$('.plan-waves__hold button').textContent).toBe('Open board');
    expect(document.querySelector('input[aria-label="Build Shared list"]')).toBeNull();
    const gated = [...document.querySelectorAll<HTMLElement>('.plan-waves__card')].find((node) => node.dataset['key'] === 'shared-list');
    expect(gated?.textContent).toContain('Waits on your answer.');
    r.$('[data-focus="answer:board-layout"]').click();
    expect(r.actions.openDeckAt).toHaveBeenCalledWith('board-layout');
  });
});

describe('a refusal', () => {
  it('is shown in its own words next to the button, with the next step', async () => {
    const r = rig();
    r.draw();
    const refuse = async (error: PlanClientError): Promise<HTMLElement> => {
      r.actions.approveBuild.mockRejectedValueOnce(error);
      r.$('.plan-waves__go').click();
      await r.settle();
      return r.$('.plan-waves__refusal');
    };
    let box = await refuse(new PlanClientError('build_interrupted', 'GC was interrupted while handing the heists over, and nothing changed: approve again.', 503));
    expect([box.getAttribute('role'), box.querySelector('.plan-waves__refusal-words')?.textContent]).toEqual(['alert', 'GC was interrupted while handing the heists over, and nothing changed: approve again.']);
    r.$('[data-focus="again"]').click();
    await r.settle();
    // The same body again: what is on the screen.
    expect(r.actions.approveBuild).toHaveBeenCalledTimes(2);
    expect(r.actions.approveBuild.mock.calls[1]).toEqual(r.actions.approveBuild.mock.calls[0]);
    expect(r.$$('.plan-waves__refusal')).toHaveLength(0);

    r.draw();
    box = await refuse(new PlanClientError('build_held', '“How do you two sign in?” waits for your answer, and it holds Barcode scanning.', 409, { holds: [{ key: 'sign-in', reason: 'waiting', heists: ['barcode-scanning'], steps: [], wholePlan: false }] }));
    r.$('[data-focus="refusal-answer"]').click();
    expect(r.actions.openDeckAt).toHaveBeenCalledWith('sign-in');

    box = await refuse(new PlanClientError('build_stale', 'Margo wrote version 4 after version 3, the one you read: she changed Live updates. Read version 4, then approve it.', 409, { revision: 4, changes: [] }));
    expect(box.textContent).toBe('Margo wrote version 4 after version 3, the one you read: she changed Live updates. Read version 4, then approve it.The build plan below is the newest version now: read it, then approve it.');

    // The queue moved under the press: GC names the heists, and the plan
    // below says how each stands.
    for (const [code, details] of [['build_stale', { heists: ['quick-add'], revision: 3, changes: [] }], ['build_overtaken', {}]] as const) {
      box = await refuse(new PlanClientError(code, 'Quick add changed in the queue a moment ago: read the plan again, then approve.', 409, details));
      expect(box.querySelector('.plan-waves__refusal-next')?.textContent).toBe('The build plan below says how each heist stands now: read it, then approve what is left.');
    }
    box = await refuse(new PlanClientError('build_selection', 'Quick add waits on Barcode scanning: tick Barcode scanning too, or approve it first.', 409));
    expect([box.textContent, box.querySelector('button')]).toEqual(['Quick add waits on Barcode scanning: tick Barcode scanning too, or approve it first.', null]);

    box = await refuse(new PlanClientError('planner_working', 'Margo is working on Invoice export right now. Approve once she has finished, so the plan you approve is the one you read.', 409));
    expect(box.querySelector('button')).toBeNull();

    // No answer: the page can't tell whether it went through, and says so,
    // never in the browser's words.
    box = await refuse(new PlanClientError('plan_unreachable', 'GC did not answer: Failed to fetch'));
    expect([box.querySelector('.plan-waves__refusal-words')?.textContent, box.querySelector('[data-focus="again"]')?.textContent]).toEqual([
      'GC did not answer, so this page can\'t tell whether your approval went through. Check the connection, then press Try again: an approval sent twice hands nothing over twice.',
      'Try again',
    ]);
    box = await refuse(new TypeError('Failed to fetch') as unknown as PlanClientError);
    expect(r.$('.plan-waves').textContent).not.toContain('Failed to fetch');
    // A tick changed: the refusal was about other ticks, and goes.
    const first = r.$<HTMLInputElement>('.plan-waves__tick-box');
    first.checked = false;
    first.dispatchEvent(new Event('change'));
    expect(r.$$('.plan-waves__refusal')).toHaveLength(0);
  });
});

describe('after approving', () => {
  it('says on each card what its heist is now, the pull request one tap away, and keeps every card\'s row whatever it says', () => {
    const r = rig();
    r.draw();
    const rows = (): readonly number[] => r.$$('.plan-waves__card').map((node) => node.querySelectorAll('.plan-waves__row').length);
    expect(rows()).toEqual([1, 1, 1, 1, 1]);
    r.draw({
      build: buildView({
        approvals: [approval(KEYS)],
        blueprintFile: { path: COPY, current: true },
        // Each one a build can be in: only what all it waits for is merged has started.
        status: status(
          { 'shared-list': 'merged', 'barcode-scanning': 'ready-to-merge', 'quick-add': 'waiting', 'live-updates': 'with-perkins', 'offline-ticks': 'waiting' },
          { 'quick-add': 'Waiting for you to merge Barcode scanning', 'offline-ticks': 'Waiting on Live updates' },
        ),
      }, handedAll),
    });
    expect(rows()).toEqual([1, 1, 1, 1, 1]);
    expect(r.$$('.plan-waves__approve')).toHaveLength(0);
    expect(r.text('.plan-waves__row')).toEqual(['Merged', 'Ready for you to merge ↗', 'Waiting for you to merge Barcode scanning', 'With Perkins', 'Waiting on Live updates']);
    expect(r.$$('.plan-waves__card').map((node) => node.dataset['tone'])).toEqual(['done', 'you', 'quiet', 'perkins', 'quiet']);
    const link = r.$<HTMLAnchorElement>('.plan-waves__pr');
    expect([link.href, link.getAttribute('aria-label')]).toEqual(['https://example.com/pantry-pal/pull/1', 'Ready for you to merge: open the pull request for Barcode scanning']);
    // A plain count until every heist is merged, as the band says it.
    expect([r.$('.plan-waves__sum').textContent, r.$('.plan-waves__sum').classList.contains('is-done')]).toEqual(['1 of 5 merged', false]);
    r.draw({ build: buildView({ approvals: [approval(KEYS)], blueprintFile: { path: COPY, current: true }, status: status(Object.fromEntries(KEYS.map((key) => [key, 'merged' as const]))) }, handedAll) });
    expect([r.$('.plan-waves__sum').textContent, r.$('.plan-waves__sum').classList.contains('is-done')]).toEqual(['all 5 merged', true]);
  });

  it('keeps Approve for the heists left, with what was approved said there', async () => {
    const r = rig();
    r.draw();
    const box = r.$<HTMLInputElement>('.plan-waves__card[data-key="live-updates"] .plan-waves__tick-box');
    box.checked = false;
    box.dispatchEvent(new Event('change'));
    r.$('.plan-waves__go').click();
    await r.settle();
    r.draw({
      build: buildView({
        approvals: [approval(['shared-list', 'barcode-scanning', 'quick-add'])],
        blueprintFile: { path: COPY, current: true },
        status: status({ 'shared-list': 'queued', 'barcode-scanning': 'queued', 'quick-add': 'waiting' }),
      }, { 'shared-list': 'handed-over', 'barcode-scanning': 'handed-over', 'quick-add': 'handed-over' }),
    });
    expect(r.text('.plan-waves__lead')).toEqual(['Approve the rest of the build plan']);
    expect(r.text('.plan-waves__approve .plan-waves__approved')).toEqual([APPROVED_WORDS]);
    expect(r.$$('.plan-waves__tick-box').map((node) => node.closest<HTMLElement>('.plan-waves__card')!.dataset['key'])).toEqual(['live-updates', 'offline-ticks']);
    expect(r.text('.plan-waves__sentence')).toEqual(['GC hands Live updates and Offline ticks over: they go to the minions once what they wait for is merged. Each comes back as a pull request for you to merge.']);
  });

  it('says "Approved" only for the moment after the press: it goes once a heist it handed over moves on, and never comes back', async () => {
    const r = rig();
    r.draw();
    r.$('.plan-waves__go').click();
    await r.settle();
    const after = (states: Readonly<Record<string, HeistState>>): void =>
      r.draw({ build: buildView({ approvals: [approval(KEYS)], blueprintFile: { path: COPY, current: true }, status: status(states) }, handedAll) });
    const words = [APPROVED_WORDS];
    // The status has not heard of the approval yet: it still reads as at the press.
    after({});
    expect(r.text('.plan-waves__approved')).toEqual(words);
    const queued = { 'shared-list': 'queued', 'barcode-scanning': 'queued', 'quick-add': 'waiting', 'live-updates': 'waiting', 'offline-ticks': 'waiting' } as const;
    after(queued);
    expect(r.text('.plan-waves__approved')).toEqual(words);
    after({ ...queued, 'shared-list': 'working' });
    expect([r.$$('.plan-waves__approved').length, r.$('.plan-waves__approved-gap').style.height]).toEqual([0, '0px']);
    after(queued);
    expect(r.$$('.plan-waves__approved')).toHaveLength(0);
  });

  it('drops "Approved" once a heist has stopped, and then says only what can be done', async () => {
    const r = rig();
    r.draw();
    r.$('.plan-waves__go').click();
    await r.settle();
    r.draw({
      build: buildView({
        approvals: [approval(KEYS)],
        blueprintFile: { path: COPY, current: true },
        status: status({ 'shared-list': 'failed', 'barcode-scanning': 'queued', 'quick-add': 'waiting', 'live-updates': 'waiting', 'offline-ticks': 'waiting' }),
      }, { ...handedAll, 'shared-list': 'failed' }),
    });
    expect([r.text('.plan-waves__lead'), r.$$('.plan-waves__approved').length]).toEqual([['Try again what stopped'], 0]);
  });

  it('shows an earlier version read only: no Approve and no row', () => {
    const r = rig();
    r.draw({ latest: 4 });
    expect(r.$$('.plan-waves__approve, .plan-waves__row, .plan-waves__tick-box')).toHaveLength(0);
  });
});

describe('a build plan approved before', () => {
  it('says a heist brought back after its take-out is built from the start, never as a change (#814)', () => {
    const r = rig();
    const shown = (job: string | null) => {
      const view = buildView({
        approvals: [approval(KEYS)],
        blueprintFile: { path: COPY, current: true },
        status: status({ 'shared-list': 'merged', 'barcode-scanning': 'merged', 'quick-add': 'merged', 'live-updates': 'merged', 'offline-ticks': 'working' }),
      }, { ...handedAll, 'offline-ticks': 'started' });
      r.draw({ build: { ...view, heists: view.heists.map((heist) => (heist.key === 'offline-ticks' ? { ...heist, base: { id: 'out', job, takeOut: true as const } } : heist)) } });
      const card = '.plan-waves__card[data-key="offline-ticks"]';
      return [r.text(`${card} .plan-waves__tick`)[0], r.$(`${card} .plan-waves__tick-box`).getAttribute('aria-label'), r.text(`${card} .plan-waves__handover`)[0], r.text('.plan-waves__sentence')[0]];
    };
    const running = shown('working');
    expect(running.slice(0, 3)).toEqual(["Build it once it's taken out", 'Build Offline ticks from the beginning once its earlier version is taken out', expect.stringContaining('Its earlier version is being taken out.')]);
    expect(running[3]).toContain('GC hands Offline ticks over: it goes to the minions once what it waits for is merged.');
    const merged = shown('merged');
    expect(merged.slice(0, 3)).toEqual(['Build it', 'Build Offline ticks', expect.stringContaining('Its earlier version was taken out.')]);
    expect(merged[3]).toContain('GC hands Offline ticks');
    expect(merged[3]).not.toContain('GC changes');
  });

  it('gives a heist that started its change tick, keeps its state words, and tries a stopped one again only when ticked', async () => {
    const r = rig();
    r.draw({
      build: buildView({
        approvals: [approval(KEYS)],
        blueprintFile: { path: COPY, current: true },
        status: status({ 'shared-list': 'merged', 'barcode-scanning': 'working', 'quick-add': 'queued', 'live-updates': 'failed', 'offline-ticks': 'queued' }),
      }, { 'shared-list': 'handed-over', 'barcode-scanning': 'started', 'quick-add': 'changed', 'live-updates': 'failed', 'offline-ticks': 'handed-over' }, { 'live-updates': ['offline-ticks'] }),
    });
    expect(r.text('.plan-waves__lead')).toEqual(['Approve what changed']);
    const row = (key: string): HTMLElement => r.$(`.plan-waves__card[data-key="${key}"] .plan-waves__row`);
    const box = (key: string): HTMLInputElement | null => row(key).querySelector<HTMLInputElement>('.plan-waves__tick-box');
    // The status stays on every card; the tick stands beside it.
    expect(KEYS.map((key) => row(key).textContent)).toEqual([
      'Merged',
      'A minion is building itMake the change once it\'s merged',
      'Queued for the next free minionBuild the new version',
      'Failed: it ended without a pull request to mergeTry it again',
      'Queued for the next free minion',
    ]);
    expect(row('live-updates').classList.contains('is-both')).toBe(true);
    // Started: its change is a tick; changed work waits for the next version.
    expect([box('barcode-scanning')?.checked, box('barcode-scanning')?.getAttribute('aria-label'), box('quick-add')?.checked, box('live-updates')?.checked, box('live-updates')?.getAttribute('aria-label')])
      .toEqual([true, 'Make the change to Barcode scanning once its first version is merged', true, false, 'Try Live updates again: a new minion starts it from the beginning']);
    expect(r.text('.plan-waves__handover')).toEqual([
      'It is built as version 3 reads it.',
      'Changed since you approved it.',
      'Try it again hands it to a new minion, who starts from the beginning.',
    ]);
    expect(r.$('.plan-waves__card[data-key="live-updates"]').dataset['tone']).toBe('stopped');
    // The started change and the changed version open ticked; the stopped one waits for the owner.
    expect([r.$('.plan-waves__go').textContent, r.$('.plan-waves__why-wait').textContent]).toEqual(['Approve 2 of 3', '']);
    // Leaving the started change out leaves out what waits on it too.
    box('barcode-scanning')!.checked = false;
    box('barcode-scanning')!.dispatchEvent(new Event('change'));
    expect([box('quick-add')?.checked, r.text('.plan-waves__left li')]).toEqual([false, [
      'Barcode scanning changed since you approved it: left unticked, it is built as you approved it.',
      'Quick add changed since you approved it: left unticked, it is built as you approved it.',
    ]]);
    // Handing one over again takes along what waits on its old entry.
    box('live-updates')!.checked = true;
    box('live-updates')!.dispatchEvent(new Event('change'));
    expect(r.text('.plan-waves__left li')).toEqual([
      'Barcode scanning changed since you approved it: left unticked, it is built as you approved it.',
      'Quick add changed since you approved it: left unticked, it is built as you approved it.',
      'GC hands Offline ticks over again too: it waits on Live updates.',
    ]);
    // What it waits for is merged: the minions can take it at once.
    expect(r.text('.plan-waves__sentence')[0]).toContain('GC hands Live updates to the minions now.');
    r.$('.plan-waves__go').click();
    await r.settle();
    expect(r.actions.approveBuild).toHaveBeenCalledWith({ revision: 3, sha256: 'a'.repeat(64), selected: ['live-updates'], blueprintFile: true });
  });

  it('ticks what changed since, brings along what a ticked one waits on, and says what one left unticked means', () => {
    const r = rig();
    r.draw({
      build: buildView({
        approvals: [approval(KEYS)],
        blueprintFile: { path: COPY, current: true },
        status: status({ 'shared-list': 'merged', 'barcode-scanning': 'queued', 'quick-add': 'waiting', 'live-updates': 'queued', 'offline-ticks': 'waiting' }),
      }, { ...handedAll, 'barcode-scanning': 'changed', 'quick-add': 'changed' }),
    });
    const box = (key: string): HTMLInputElement => r.$<HTMLInputElement>(`.plan-waves__card[data-key="${key}"] .plan-waves__tick-box`);
    expect([box('barcode-scanning').checked, box('quick-add').checked, box('quick-add').getAttribute('aria-label')])
      .toEqual([true, true, 'Build Quick add as it reads now, in place of the version you approved']);
    expect(r.text('.plan-waves__sentence')).toEqual(['GC hands Barcode scanning to the minions now. Each comes back as a pull request for you to merge. Quick add goes to the minions once what it waits for is merged.']);
    // Leaving out what it waits on leaves it out too, and says so.
    box('barcode-scanning').checked = false;
    box('barcode-scanning').dispatchEvent(new Event('change'));
    expect([box('quick-add').checked, r.text('.plan-waves__left li')]).toEqual([false, [
      'Barcode scanning changed since you approved it: left unticked, it is built as you approved it.',
      'Quick add changed since you approved it: left unticked, it is built as you approved it.',
    ]]);
    // Ticking it brings along what it waits on.
    box('quick-add').checked = true;
    box('quick-add').dispatchEvent(new Event('change'));
    expect([box('barcode-scanning').checked, r.$('.plan-waves__go').textContent]).toEqual([true, 'Approve']);
  });

  it('says what GC says of another approval beside the work, where the page has no note of its own', () => {
    const r = rig();
    const said = status({ 'shared-list': 'merged', 'barcode-scanning': 'ready-to-merge', 'quick-add': 'waiting', 'live-updates': 'working', 'offline-ticks': 'waiting' });
    r.draw({
      build: buildView({
        approvals: [approval(KEYS)],
        blueprintFile: { path: COPY, current: true },
        status: { ...said, heists: said.heists.map((heist) => (heist.key === 'barcode-scanning' ? { ...heist, changed: 'Approved as version 2 read it; version 3\'s change follows once this is merged' } : heist)) },
      }, handedAll),
    });
    expect(r.text('.plan-waves__card[data-key="barcode-scanning"] .plan-waves__handover')).toEqual(['Approved as version 2 read it; version 3\'s change follows once this is merged.']);
    expect(r.text('.plan-waves__card[data-key="barcode-scanning"] .plan-waves__row')).toEqual(['Ready for you to merge ↗']);
  });

  it('says what this version dropped, cancels one not started with the approval, and approves with nothing ticked when that is all', async () => {
    const r = rig();
    const base = status({});
    r.draw({
      build: buildView({
        approvals: [approval(KEYS)],
        blueprintFile: { path: COPY, current: true },
        dropped: [
          { key: 'sync', title: 'Sync', entryId: 'e9', started: false, moves: [], sameWork: [], takeOut: false },
          { key: 'export', title: 'Export', entryId: 'e8', started: true, moves: [], sameWork: [], takeOut: false },
          { key: 'share', title: 'Share', entryId: 'e7', started: true, moves: [], sameWork: [], takeOut: false },
        ],
        status: {
          ...base,
          heists: [
            ...base.heists,
            { ...base.heists[0]!, key: 'export', state: 'working', words: 'A minion is building it' },
            { ...base.heists[0]!, key: 'share', state: 'ready-to-merge', words: 'Ready for you to merge', jobId: 'job-share', prUrl: 'https://example.com/pantry-pal/pull/9' },
          ],
        },
      }, handedAll),
    });
    expect(r.text('.plan-waves__dropped-item')).toEqual([
      'Sync — Approved before, not started. The next approval cancels it.',
      'Export — A minion is building it. Unticked, it stays as built. Take it outIt finishes first and is taken out after. To stop it now instead, ask Gru.',
      'Share — Its pull request is ready for you to merge: merge it to keep the work, or close it to let it go. Its pull request ↗ Take it out',
    ]);
    expect(r.$<HTMLAnchorElement>('.plan-waves__dropped-item[data-key="share"] .plan-waves__link').href).toBe('https://example.com/pantry-pal/pull/9');
    // Take it out is off by default; the approval still cancels Sync, which never started.
    expect(r.$$('.plan-waves__tick-box').map((box) => (box as HTMLInputElement).checked)).toEqual([false, false]);
    expect([r.text('.plan-waves__sentence'), r.$('.plan-waves__go').getAttribute('aria-disabled')]).toEqual([['GC cancels Sync, which this version no longer has.'], null]);
    const words = 'The build plan for Pantry Pal was approved. Sync is no longer in the plan and was cancelled before it started.';
    r.actions.approveBuild.mockResolvedValueOnce({ approval: approval([]), handedOver: [], cancelled: [{ key: 'sync', title: 'Sync', entryId: 'e9' }], again: false, words });
    r.$('.plan-waves__go').click();
    await r.settle();
    expect(r.actions.approveBuild).toHaveBeenCalledWith({ revision: 3, sha256: 'a'.repeat(64), selected: [], blueprintFile: true });
    expect(r.text('.plan-waves__approved')).toEqual([words]);
  });

  it('says an approval sent again went through already, in GC\'s words: nothing is handed over twice', async () => {
    const r = rig();
    r.draw();
    const words = 'This approval of Pantry Pal went through already: nothing is handed over twice.';
    r.actions.approveBuild.mockResolvedValueOnce({ approval: approval(KEYS), handedOver: [], cancelled: [], again: true, words });
    r.$('.plan-waves__go').click();
    await r.settle();
    expect(r.text('.plan-waves__approved')).toEqual([words]);
  });

  it('with only the copy of the Blueprint left, says so in one quiet line with its own small button', async () => {
    const r = rig();
    r.draw({ build: buildView({ approvals: [{ ...approval(KEYS), blueprintFile: true }], status: status(Object.fromEntries(KEYS.map((key) => [key, 'queued' as const]))) }, handedAll) });
    expect(r.$$('.plan-waves__approve, .plan-waves__go')).toHaveLength(0);
    expect(r.text('.plan-waves__copy-line')).toEqual([`Every heist is handed over. The copy of the Blueprint in pantry-pal is from an earlier version: ${COPY}. Anyone who can see the repository can read it.`]);
    const go = r.$('.plan-waves__copy-go');
    expect(go.textContent).toBe('Update the copy in pantry-pal');
    go.click();
    await r.settle();
    expect(r.actions.approveBuild).toHaveBeenCalledWith({ revision: 3, sha256: 'a'.repeat(64), selected: [], blueprintFile: true });
    // Never a copy put in before: it says that it is not there yet.
    r.draw({ build: buildView({ approvals: [{ ...approval(KEYS), blueprintFile: false }], status: status({}) }, handedAll) });
    expect(r.$('.plan-waves__copy-go').textContent).toBe('Put the Blueprint in pantry-pal');
    // While Margo works it waits, and says why.
    r.draw({ turn: 'thinking' });
    expect([r.$('.plan-waves__copy-go').getAttribute('aria-disabled'), r.$('.plan-waves__copy-only .plan-waves__why-wait').textContent])
      .toEqual(['true', 'Margo is working on the plan. Approve once she has finished, so what you approve is what you read.']);
  });
});

describe('what GC says is too large', () => {
  it('holds back a heist too large and what waits on it, leads to the heist to ask Margo, and leaves the copy out when it is too long', async () => {
    const r = rig();
    r.draw({
      build: buildView({
        limits: [
          { kind: 'heist', heists: ['live-updates'], words: '“Live updates” carries too much of the plan for one minion: split it into smaller heists, or shorten what it builds on.' },
          { kind: 'blueprint', heists: [], words: 'The Blueprint is too long to put in the repository as one file: shorten it.' },
          { kind: 'approval', heists: [], words: 'Together the heists carry more of the plan than GC hands over in one approval: approve them in parts.' },
        ],
      }),
    });
    expect(r.text('.plan-waves__card[data-key="live-updates"] .plan-waves__row')).toEqual(['Too much for one minion: ask Margo to split it.']);
    expect(r.text('.plan-waves__card[data-key="offline-ticks"] .plan-waves__row')).toEqual(['Waits for Live updates, which is too much for one minion.']);
    expect(r.text('.plan-waves__hold[data-limit="heist"] .plan-waves__hold-words')).toEqual(['“Live updates” carries too much of the plan for one minion: split it into smaller heists, or shorten what it builds on.']);
    expect(r.text('.plan-waves__approve > .plan-waves__limit')).toEqual(['Together the heists carry more of the plan than GC hands over in one approval: approve them in parts.']);
    const copy = r.$<HTMLInputElement>('.plan-waves__copy-box');
    expect([copy.checked, copy.disabled, r.$('#plan-waves-copy-limit').textContent]).toEqual([false, true, 'The Blueprint is too long to put in the repository as one file: shorten it.']);
    expect(r.text('.plan-waves__sentence')).toEqual(['GC hands Shared list and Barcode scanning to the minions now. Each comes back as a pull request for you to merge. Quick add goes to the minions once what it waits for is merged.']);
    r.$('.plan-waves__go').click();
    await r.settle();
    expect(r.actions.approveBuild).toHaveBeenCalledWith({ revision: 3, sha256: 'a'.repeat(64), selected: ['shared-list', 'barcode-scanning', 'quick-add'], blueprintFile: false });
    r.$('[data-focus="limit:live-updates"]').click();
    expect(r.$('#plan-waves-panel .plan-waves__p-title').textContent).toBe('Live updates');
  });

  it('holds back every heist when the answers are too long for a minion, or the whole plan too long to hand over', () => {
    const r = rig();
    r.draw({ build: buildView({ limits: [{ kind: 'plan', heists: KEYS, words: 'The plan is too long to hand to the minions in one piece: shorten the Blueprint.' }] }) });
    expect(new Set(r.text('.plan-waves__row'))).toEqual(new Set(['Waits until the Blueprint is shorter.']));
    expect(r.text('.plan-waves__hold-words')).toEqual(['The plan is too long to hand to the minions in one piece: shorten the Blueprint.']);
    r.draw({ build: buildView({ limits: [{ kind: 'answers', heists: KEYS, words: 'The answers are too long for a minion to read whole: fold them into the Blueprint.' }] }) });
    expect(new Set(r.text('.plan-waves__row'))).toEqual(new Set(['Waits until the answers are folded into the Blueprint.']));
    expect(r.text('.plan-waves__hold-words')).toEqual(['The answers are too long for a minion to read whole: fold them into the Blueprint.']);
    // The copy alone can still go in.
    expect([r.$('.plan-waves__go').getAttribute('aria-disabled'), r.text('.plan-waves__sentence')]).toEqual([null, [COPY_SENTENCE.replace('GC also puts', 'GC puts')]]);
  });
});

describe('a heist\'s panel', () => {
  it('opens on a tap with its goal, done when, requirements, steps, what it waits for and what waits for it, and closes back to its card', () => {
    const r = rig();
    r.draw();
    r.$<HTMLButtonElement>('.plan-waves__card[data-key="live-updates"] .plan-waves__open').click();
    const panel = r.$('#plan-waves-panel');
    expect(r.$('.plan-waves__card[data-key="live-updates"] .plan-waves__open').getAttribute('aria-expanded')).toBe('true');
    // Shown open: on a phone it is a sheet from the bottom, as a step's is.
    expect(panel.dataset['open']).toBe('true');
    expect(document.activeElement).toBe(panel.querySelector('.plan-waves__p-title'));
    expect(r.text('#plan-waves-panel .plan-waves__p-label')).toEqual(['What it delivers', 'Done when', 'Requirements', 'Its steps in How it works', 'It waits for', 'Waiting for it']);
    expect(r.text('#plan-waves-panel .plan-waves__p-md')).toEqual([
      'A change made on one phone shows on the other within a minute, with a quiet buzz.',
      'An item added on one phone shows on the other within a minute.',
    ]);
    expect(r.$('[data-focus="p-heist:shared-list"]').closest('.plan-waves__p-part')?.textContent).toContain('Because it sends each change to the list both phones share');
    // A step goes to How it works.
    const step = r.$$('#plan-waves-panel [data-focus^="p-step:"]')[0]!;
    step.click();
    expect(r.showStep).toHaveBeenCalledWith(step.dataset['focus']!.slice('p-step:'.length));
    // What it waits for opens that heist.
    r.$('[data-focus="p-heist:offline-ticks"]').click();
    expect(r.$('#plan-waves-panel .plan-waves__p-title').textContent).toBe('Offline ticks');
    // Escape closes it, and the focus goes back to its card.
    r.$('#plan-waves-panel').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(r.$$('#plan-waves-panel')).toHaveLength(0);
    expect((document.activeElement as HTMLElement).dataset['focus']).toBe('card:offline-ticks');
  });

  it('asks Margo about the heist, the words kept through a new read until they are sent', async () => {
    const r = rig();
    r.draw();
    r.$('.plan-waves__card[data-key="quick-add"] .plan-waves__open').click();
    const box = r.$<HTMLTextAreaElement>('#plan-waves-panel-ask');
    box.value = 'Why does it wait for both?';
    box.dispatchEvent(new Event('input'));
    box.focus();
    r.draw();
    expect(r.$<HTMLTextAreaElement>('#plan-waves-panel-ask')).toBe(box);
    expect(document.activeElement).toBe(box);
    r.$('#plan-waves-panel .plan-waves__talk button').click();
    await r.settle();
    expect(r.actions.say).toHaveBeenCalledWith('Why does it wait for both?', { kind: 'heist', key: 'quick-add', intent: 'ask', revision: 3 });
    expect([box.value, r.$('#plan-waves-panel .plan-flow__talk-status').textContent]).toEqual(['', 'Sent. Margo answers in the conversation.']);
  });

  it('says what the heist is now, and why it stopped', () => {
    const r = rig();
    r.draw({ build: buildView({ approvals: [approval(KEYS)], blueprintFile: { path: COPY, current: true }, status: status({ 'offline-ticks': 'failed' }) }, { ...handedAll, 'offline-ticks': 'failed' }) });
    // Only a heist that stopped is left: Approve says so.
    expect(r.text('.plan-waves__lead')).toEqual(['Try again what stopped']);
    r.$('.plan-waves__card[data-key="offline-ticks"] .plan-waves__open').click();
    expect(r.text('#plan-waves-panel .plan-waves__p-state')).toEqual(['Failed: it ended without a pull request to merge']);
    // Its reason once, not again as a note.
    expect(r.$('#plan-waves-panel').textContent?.split('it ended without a pull request to merge')).toHaveLength(2);
  });
});

describe('the columns out of sight', () => {
  it('says them again when the frame narrows and the columns, already at their narrowest, do not', () => {
    const watched: Element[] = [];
    let changed: (() => void) | null = null;
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { changed = callback; }
      observe(target: Element): void { watched.push(target); }
      unobserve(): void {}
      disconnect(): void {}
    });
    try {
      const r = rig();
      r.draw();
      const frame = r.$('.plan-waves__frame');
      expect(watched).toContain(frame);
      const rect = (left: number, right: number): DOMRect => ({ left, right, top: 0, bottom: 100, width: right - left, height: 100, x: left, y: 0, toJSON: () => ({}) }) as DOMRect;
      const width = vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(rect(0, 1000));
      r.$$('.plan-waves__col').forEach((col, index) => vi.spyOn(col, 'getBoundingClientRect').mockReturnValue(rect(index * 300, index * 300 + 280)));
      changed!();
      expect(r.$('#plan-waves-more').hidden).toBe(true);
      width.mockReturnValue(rect(0, 600));
      changed!();
      expect(r.$('#plan-waves-more').hidden).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('the large view', () => {
  it('lifts the waves over the page in a dialog, keeps their place, and Escape puts them back with the focus on Expand', () => {
    const r = rig();
    r.draw();
    r.$('[data-focus="large"]').click();
    const layer = r.$<HTMLDialogElement>('dialog.plan-waves-layer');
    expect(layer.contains(r.$('.plan-waves'))).toBe(true);
    expect(r.mount.querySelector('.plan-waves__away')).not.toBeNull();
    expect(r.$('.plan-waves').classList.contains('is-large')).toBe(true);
    expect(document.activeElement?.id).toBe('plan-waves-title');
    layer.dispatchEvent(new Event('cancel', { cancelable: true }));
    expect(r.$$('dialog.plan-waves-layer')).toHaveLength(0);
    expect(r.mount.querySelector('.plan-waves')).not.toBeNull();
    expect((document.activeElement as HTMLElement).dataset['focus']).toBe('large');
  });

  it('shows every requirement a card builds, never "and N more"; put back, the card shows four again (owner 2026-12-19)', () => {
    const r = rig();
    const more = ['R5', 'R6', 'R7', 'R8', 'R9', 'R10'].map((id) => ({ id, text: `Requirement ${id}.`, source: 'margo' as const, dropped: false }));
    const wide: BlueprintDocument = {
      ...agreed,
      requirements: [...agreed.requirements, ...more] as BlueprintDocument['requirements'],
      build: { ...agreed.build!, heists: agreed.build!.heists.map((heist) => (heist.key === 'shared-list' ? { ...heist, covers: ['R1', ...more.map((item) => item.id)] } : heist)) },
    };
    r.draw({ blueprint: revision(3, wide) });
    const card = (): HTMLElement => r.$('.plan-waves__card[data-key="shared-list"]');
    const shown = (): [string[], number] => [[...card().querySelectorAll('.plan-waves__build .plan-waves__rid')].map((id) => id.textContent ?? ''), card().querySelectorAll('.plan-waves__more-reqs').length];
    expect(shown()).toEqual([['R1', 'R5', 'R6', 'R7'], 1]);
    r.$('[data-focus="large"]').click();
    expect(shown()).toEqual([['R1', 'R5', 'R6', 'R7', 'R8', 'R9', 'R10'], 0]);
    r.$<HTMLDialogElement>('dialog.plan-waves-layer').dispatchEvent(new Event('cancel', { cancelable: true }));
    expect(shown()).toEqual([['R1', 'R5', 'R6', 'R7'], 1]);
  });
});

describe('the owner\'s choices', () => {
  it('keeps the unticks, the open panel and what they typed to Margo while the page is open, across another plan and back', () => {
    const r = rig();
    r.draw();
    const box = (key: string): HTMLInputElement => r.$<HTMLInputElement>(`.plan-waves__card[data-key="${key}"] .plan-waves__tick-box`);
    box('barcode-scanning').checked = false;
    box('barcode-scanning').dispatchEvent(new Event('change'));
    r.$('.plan-waves__card[data-key="quick-add"] .plan-waves__open').click();
    const ask = r.$<HTMLTextAreaElement>('#plan-waves-panel-ask');
    ask.value = 'Why both?';
    ask.dispatchEvent(new Event('input'));
    // Another plan, then this one again: a new part.
    r.reopen();
    expect(KEYS.map((key) => box(key).checked)).toEqual([true, false, false, true, true]);
    expect([r.$('#plan-waves-panel .plan-waves__p-title').textContent, r.$<HTMLTextAreaElement>('#plan-waves-panel-ask').value]).toEqual(['Quick add', 'Why both?']);
    expect(r.$$('.plan-waves__regained')).toHaveLength(0);
  });

  it('ticks a heist Margo changed again and says so beside Approve, naming it: never a silent tick', async () => {
    const r = rig();
    r.draw();
    const box = (key: string): HTMLInputElement => r.$<HTMLInputElement>(`.plan-waves__card[data-key="${key}"] .plan-waves__tick-box`);
    box('live-updates').checked = false;
    box('live-updates').dispatchEvent(new Event('change'));
    const changed: BlueprintDocument = { ...agreed, build: { ...agreed.build!, heists: agreed.build!.heists.map((heist) => (heist.key === 'live-updates' ? { ...heist, goal: `${heist.goal} Faster.` } : heist)) } };
    r.draw({ blueprint: revision(4, changed), build: buildView({ revision: 4 }) });
    expect(KEYS.map((key) => box(key).checked)).toEqual([true, true, true, true, false]);
    expect([r.text('.plan-waves__regained li'), r.$('.plan-waves__regained').getAttribute('role')])
      .toEqual([['Margo changed Live updates: it is ticked again, look before you approve.'], 'status']);
    r.$('.plan-waves__go').click();
    await r.settle();
    // What is on the screen is what is sent.
    expect(r.actions.approveBuild).toHaveBeenCalledWith({ revision: 4, sha256: 'a'.repeat(64), selected: ['shared-list', 'barcode-scanning', 'quick-add', 'live-updates'], blueprintFile: true });
  });

  it('hands over once however often Approve is pressed while it goes, with the ticks locked meanwhile', async () => {
    const r = rig();
    r.draw();
    let answer!: (approved: PlanBuildApprovedJson) => void;
    r.actions.approveBuild.mockImplementationOnce(() => new Promise<PlanBuildApprovedJson>((resolve) => { answer = resolve; }));
    const drawnBefore = r.$('.plan-waves__go');
    drawnBefore.click();
    r.$('.plan-waves__go').click();
    // Even a press that reaches the button as drawn before the first went out.
    drawnBefore.click();
    expect(r.actions.approveBuild).toHaveBeenCalledTimes(1);
    expect([r.$('.plan-waves__go').textContent, r.$('.plan-waves__go').getAttribute('aria-disabled')]).toEqual(['Approving…', 'true']);
    expect((r.$$('.plan-waves__tick-box') as HTMLInputElement[]).every((box) => box.disabled)).toBe(true);
    answer({ approval: approval(KEYS), handedOver: [], cancelled: [], again: false, words: APPROVED_WORDS });
    await r.settle();
    expect(r.text('.plan-waves__approved')).toEqual([APPROVED_WORDS]);
  });
});

describe('what this page can\'t say', () => {
  it('says GC said something this page doesn\'t know, on the card and over Approve, never in green', () => {
    const r = rig();
    const said = status({ 'barcode-scanning': 'queued' });
    r.draw({
      build: buildView({
        approvals: [approval(['shared-list', 'barcode-scanning'])],
        status: { ...said, heists: said.heists.map((heist) => (heist.key === 'barcode-scanning' ? { ...heist, state: 'resting' as HeistState } : heist)) },
      }, { 'shared-list': 'paused' as PlanHandover, 'barcode-scanning': 'handed-over' }),
    });
    const unknown = 'GC says something this page doesn\'t know: reload it.';
    for (const key of ['shared-list', 'barcode-scanning']) {
      const card = r.$(`.plan-waves__card[data-key="${key}"]`);
      // Once on the card, never twice: the same unknown state or handover.
      expect(card.textContent!.split(unknown).length - 1, key).toBe(1);
      expect(card.querySelector('.plan-waves__handover'), key).toBeNull();
      expect(card.dataset['tone']).toBe('quiet');
    }
    expect(r.text('.plan-waves__card[data-key="shared-list"] .plan-waves__row')).toEqual([unknown]);
    // Once in its panel too, even when the handover and the state are both unknown.
    r.draw({
      build: buildView({
        approvals: [approval(['shared-list'])],
        status: { ...said, heists: said.heists.map((heist) => (heist.key === 'shared-list' ? { ...heist, state: 'resting' as HeistState } : heist)) },
      }, { 'shared-list': 'paused' as PlanHandover }),
    });
    r.$('.plan-waves__card[data-key="shared-list"] .plan-waves__open').click();
    expect(r.$('#plan-waves-panel').textContent!.split(unknown).length - 1).toBe(1);
    expect([r.$('.plan-waves__go').getAttribute('aria-disabled'), r.$('.plan-waves__why-wait').textContent]).toEqual(['true', unknown]);
  });

  it('shows GC merging a pull request as work under way, not as done', () => {
    const r = rig();
    r.draw({ build: buildView({ approvals: [approval(KEYS)], blueprintFile: { path: COPY, current: true }, status: status({ 'shared-list': 'merging' }) }, handedAll) });
    expect([r.$('.plan-waves__card[data-key="shared-list"]').dataset['tone'], r.text('.plan-waves__card[data-key="shared-list"] .plan-waves__row')]).toEqual(['work', ['Passed: it is being merged']]);
  });

  it('says a read of the build that failed, with Try again, and keeps what was read before', () => {
    const r = rig();
    r.draw({ buildError: 'GC did not answer. Check the connection.' });
    expect(r.text('.plan-waves__read-failed p')).toEqual(['GC could not say how this build stands: GC did not answer. Check the connection.']);
    expect(r.$$('.plan-waves__go')).toHaveLength(1);
    r.$('[data-focus="read-again"]').click();
    expect(r.actions.readBuildAgain).toHaveBeenCalledTimes(1);
    r.draw({ buildError: null });
    expect(r.$$('.plan-waves__read-failed')).toHaveLength(0);
  });

  it('lets a refusal go once what it was about changes, and keeps Approve again waiting while Approve does', async () => {
    const r = rig();
    r.draw();
    r.actions.approveBuild.mockRejectedValueOnce(new PlanClientError('build_interrupted', 'GC was interrupted while handing the heists over, and nothing changed: approve again.', 503));
    r.$('.plan-waves__go').click();
    await r.settle();
    // Approve waits (GC lost the repository): so does Approve again.
    r.draw({ build: buildView({ repo: null }) });
    const again = r.$('[data-focus="again"]');
    expect(again.getAttribute('aria-disabled')).toBe('true');
    again.click();
    await r.settle();
    expect(r.actions.approveBuild).toHaveBeenCalledTimes(1);
    // A heist moved on since: the refusal was about how things stood.
    r.draw({ build: buildView({ status: status({ 'shared-list': 'queued' }) }) });
    expect(r.$$('.plan-waves__refusal')).toHaveLength(0);
  });
});

describe('a card', () => {
  it('links a heist that stopped to its job on BUILD and to its pull request, and is coral', () => {
    const r = rig();
    const said = status({ 'offline-ticks': 'failed' });
    r.draw({
      build: buildView({
        approvals: [approval(KEYS)], blueprintFile: { path: COPY, current: true },
        status: { ...said, heists: said.heists.map((heist) => (heist.key === 'offline-ticks' ? { ...heist, jobId: 'job-5', prUrl: 'https://example.com/pantry-pal/pull/5' } : heist)) },
      }, { ...handedAll, 'offline-ticks': 'failed' }),
    });
    const card = r.$('.plan-waves__card[data-key="offline-ticks"]');
    expect(card.dataset['tone']).toBe('stopped');
    expect([...card.querySelectorAll<HTMLAnchorElement>('.plan-waves__stopped-links a')].map((link) => [link.textContent, link.getAttribute('href')])).toEqual([
      ['See it on BUILD', '/?job=job-5'],
      ['Its pull request ↗', 'https://example.com/pantry-pal/pull/5'],
    ]);
  });

  it('is coral for a heist that stopped even when GC sends no status for it', () => {
    const r = rig();
    r.draw({ build: buildView({ approvals: [approval(KEYS)], blueprintFile: { path: COPY, current: true }, status: undefined }, { ...handedAll, 'live-updates': 'failed' }) });
    expect([r.$('.plan-waves__card[data-key="live-updates"]').dataset['tone'], r.$('.plan-waves__card[data-key="shared-list"]').dataset['tone']]).toEqual(['stopped', 'quiet']);
  });

  it('shows four requirements at most; the rest open its panel', () => {
    const r = rig();
    const more = ['R5', 'R6', 'R7', 'R8', 'R9', 'R10'].map((id) => ({ id, text: `Requirement ${id}.`, source: 'margo' as const, dropped: false }));
    const wide: BlueprintDocument = {
      ...agreed,
      requirements: [...agreed.requirements, ...more] as BlueprintDocument['requirements'],
      build: { ...agreed.build!, heists: agreed.build!.heists.map((heist) => (heist.key === 'shared-list' ? { ...heist, covers: ['R1', ...more.map((item) => item.id)] } : heist)) },
    };
    r.draw({ blueprint: revision(3, wide) });
    const card = r.$('.plan-waves__card[data-key="shared-list"]');
    expect([card.querySelectorAll('.plan-waves__build').length, card.querySelector('.plan-waves__more-reqs')?.textContent]).toEqual([4, 'and 3 more']);
    card.querySelector<HTMLElement>('.plan-waves__more-reqs')!.click();
    expect(r.$('#plan-waves-panel .plan-waves__p-title').textContent).toBe('Shared list');
  });

  it('stands heists that wait for nothing side by side, as they run', () => {
    const r = rig();
    const together: BlueprintDocument = { ...agreed, build: { ...agreed.build!, heists: agreed.build!.heists.map((heist) => ({ ...heist, after: [], because: null })) } };
    r.draw({ blueprint: revision(3, together) });
    expect([r.text('.plan-waves__col-head'), r.$('.plan-waves__grid').classList.contains('is-one')]).toEqual([['First5 at the same time'], true]);
    r.draw({ blueprint: revision(3, agreed) });
    expect(r.$('.plan-waves__grid').classList.contains('is-one')).toBe(false);
  });

  it('marks a lone heist, the only item, for the large view to give it the row; a wave of several or several waves are not lone (lead 2026-12-19)', () => {
    const r = rig();
    const lone: BlueprintDocument = { ...agreed, build: { ...agreed.build!, heists: [{ ...agreed.build!.heists[0]!, after: [], because: null }] } };
    const together: BlueprintDocument = { ...agreed, build: { ...agreed.build!, heists: agreed.build!.heists.map((heist) => ({ ...heist, after: [], because: null })) } };
    const lonely = (): boolean[] => ['is-lone', 'is-one'].map((name) => r.$('.plan-waves__grid').classList.contains(name));
    r.draw({ blueprint: revision(3, lone) });
    expect(lonely()).toEqual([true, false]);
    r.draw({ blueprint: revision(3, together) });
    expect(lonely()).toEqual([false, true]);
    r.draw({ blueprint: revision(3, agreed) });
    expect(lonely()).toEqual([false, false]);
  });
});

describe('notes on the build plan (#723)', () => {
  const titles = agreed.build!.heists.map((heist) => heist.title);

  it('takes a note under its title on the whole build plan or the heist the owner chooses, on the version shown', async () => {
    const r = rig();
    r.draw();
    const add = r.$<HTMLButtonElement>('[data-focus="addnote:build"]');
    expect([add.textContent, add.getAttribute('aria-label'), add.getAttribute('aria-expanded')]).toEqual(['Add a note', 'Add a note on Build plan', 'false']);
    add.click();
    const form = r.$('.plan-waves__head + .plan-note-form');
    const pick = form.querySelector<HTMLSelectElement>('select')!;
    // None chosen for the owner; the focus starts on Which one?.
    expect([...pick.options].map((option) => option.textContent)).toEqual(['Choose one', 'The whole build plan', ...titles]);
    expect(pick.value).toBe('');
    expect(document.activeElement).toBe(pick);
    expect(r.$('[data-focus="addnote:build"]').getAttribute('aria-expanded')).toBe('true');
    pick.value = 'heist:quick-add';
    form.querySelector('textarea')!.value = 'Typing should find things I bought before.';
    form.querySelector<HTMLButtonElement>('.plan-note-form__add')!.click();
    await r.settle();
    expect(r.actions.addNote).toHaveBeenCalledWith('Typing should find things I bought before.', { part: 'heist', key: 'quick-add', quote: null, occurrence: null, revision: 3 });
    // Added: the form goes, and the focus is back on Add a note.
    expect(r.$$('.plan-waves .plan-note-form')).toHaveLength(0);
    expect(document.activeElement).toBe(r.$('[data-focus="addnote:build"]'));
  });

  it("takes a note on one heist in its panel; Escape cancels the note and leaves the panel open", async () => {
    const r = rig();
    r.draw();
    r.$('.plan-waves__card[data-key="live-updates"] .plan-waves__open').click();
    const add = r.$<HTMLButtonElement>('[data-focus="addnote:heist:live-updates"]');
    expect([add.textContent, add.getAttribute('aria-label')]).toEqual(['Add a note on this heist', 'Add a note on Live updates']);
    add.click();
    const form = r.$('#plan-waves-panel .plan-note-form');
    expect(form.querySelector('.plan-note-form__on')?.textContent).toBe('On Build plan, “Live updates”, the whole part');
    expect(document.activeElement).toBe(form.querySelector('textarea'));
    form.querySelector('textarea')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(r.$$('.plan-waves .plan-note-form')).toHaveLength(0);
    expect(r.$$('#plan-waves-panel')).toHaveLength(1);
    expect(document.activeElement).toBe(r.$('[data-focus="addnote:heist:live-updates"]'));
    r.$('[data-focus="addnote:heist:live-updates"]').click();
    r.$<HTMLTextAreaElement>('#plan-waves-panel .plan-note-form textarea').value = 'Both phones, no refresh.';
    r.$<HTMLButtonElement>('#plan-waves-panel .plan-note-form__add').click();
    await r.settle();
    expect(r.actions.addNote).toHaveBeenCalledWith('Both phones, no refresh.', { part: 'heist', key: 'live-updates', quote: null, occurrence: null, revision: 3 });
  });

  it('keeps what the owner wrote when the panel closes, and offers to finish it', () => {
    const r = rig();
    r.draw();
    r.$('.plan-waves__card[data-key="quick-add"] .plan-waves__open').click();
    r.$('[data-focus="addnote:heist:quick-add"]').click();
    r.$<HTMLTextAreaElement>('#plan-waves-panel .plan-note-form textarea').value = 'Half a thought';
    r.$('#plan-waves-panel .plan-flow__close').click();
    r.$('.plan-waves__card[data-key="quick-add"] .plan-waves__open').click();
    const again = r.$('[data-focus="addnote:heist:quick-add"]');
    expect([again.textContent, again.getAttribute('aria-label')]).toEqual(['Finish your note', 'Finish your note on Quick add']);
    again.click();
    expect(r.$<HTMLTextAreaElement>('#plan-waves-panel .plan-note-form textarea').value).toBe('Half a thought');
  });

  it("follows Margo's new version: a heist that is gone leaves the note to go on another, under the title", () => {
    const r = rig();
    r.draw();
    r.$('.plan-waves__card[data-key="offline-ticks"] .plan-waves__open').click();
    r.$('[data-focus="addnote:heist:offline-ticks"]').click();
    r.$<HTMLTextAreaElement>('#plan-waves-panel .plan-note-form textarea').value = 'Ticks must not get lost.';
    const fewer: BlueprintDocument = { ...agreed, build: { ...agreed.build!, heists: agreed.build!.heists.filter((heist) => heist.key !== 'offline-ticks') } };
    r.draw({ blueprint: revision(4, fewer), build: null });
    const form = r.$('.plan-waves__head + .plan-note-form');
    expect(form.querySelector('[role="status"]')?.textContent).toBe('Margo wrote version 4 while you were writing. It no longer has Build plan, “Offline ticks”. Your note can go on another one: choose which.');
    expect(form.querySelector('textarea')?.value).toBe('Ticks must not get lost.');
    expect([...form.querySelectorAll('option')].map((option) => option.textContent)).toEqual(['Choose one', 'The whole build plan', ...titles.slice(0, 4)]);
  });

  it("follows Margo's new version: a heist still there keeps the note, in its panel", async () => {
    const r = rig();
    r.draw();
    r.$('.plan-waves__card[data-key="quick-add"] .plan-waves__open').click();
    r.$('[data-focus="addnote:heist:quick-add"]').click();
    r.draw({ blueprint: revision(4, agreed), build: null });
    expect(r.$('#plan-waves-panel .plan-note-form [role="status"]').textContent).toBe('Margo wrote version 4 while you were writing. Your note now goes on that version.');
    r.$<HTMLTextAreaElement>('#plan-waves-panel .plan-note-form textarea').value = 'Fine.';
    r.$<HTMLButtonElement>('#plan-waves-panel .plan-note-form__add').click();
    await r.settle();
    expect(r.actions.addNote).toHaveBeenCalledWith('Fine.', { part: 'heist', key: 'quick-add', quote: null, occurrence: null, revision: 4 });
  });

  it('is the one form open on the page: opening it leaves the other as a draft, and another opening leaves it', () => {
    const r = rig();
    r.draw();
    // A form open elsewhere on the page (the Blueprint's sections).
    const elsewhere = vi.fn();
    holdNoteForm({} as NoteForm, elsewhere);
    r.$('[data-focus="addnote:build"]').click();
    expect(elsewhere).toHaveBeenCalledOnce();
    r.$<HTMLTextAreaElement>('.plan-waves .plan-note-form textarea').value = 'Kept for later.';
    holdNoteForm({} as NoteForm, vi.fn());
    expect(r.$$('.plan-waves .plan-note-form')).toHaveLength(0);
    expect(r.$('[data-focus="addnote:build"]').textContent).toBe('Finish your note');
    r.$('[data-focus="addnote:build"]').click();
    expect(r.$<HTMLTextAreaElement>('.plan-waves .plan-note-form textarea').value).toBe('Kept for later.');
  });

  it('takes no note on an earlier version, or on a plan no longer being planned', () => {
    const r = rig();
    r.draw({ latest: 4 });
    expect(r.$$('.plan-waves .plan-note-add')).toHaveLength(0);
    r.draw({ latest: undefined, plan: { ...plan, status: 'archived' } });
    expect(r.$$('.plan-waves .plan-note-add')).toHaveLength(0);
    r.draw({ plan });
    expect(r.$$('.plan-waves .plan-note-add')).toHaveLength(1);
  });
});


describe('changes after building started', () => {
  const goal = 'One list on a small server that both phones open, and each of you adds things by scanning a barcode or typing a few letters, so nobody buys a double for a month.';
  const barcodeChanges = [{ what: 'What it builds now says', now: goal, before: 'Scanning a barcode finds the product' }];
  const quickChanges = [
    { what: 'R3 now says', now: 'Adding takes one scan.', before: 'Adding takes typing.' },
    { what: 'A new step: “Scan it”', now: 'You scan it.', before: null },
  ];

  it('shows changes cut at a word on the card and whole in the panel, with the tick words for started work', () => {
    const r = rig();
    r.draw({
      build: buildView({
        approvals: [approval(KEYS)],
        blueprintFile: { path: COPY, current: true },
        status: status({ 'shared-list': 'merged', 'barcode-scanning': 'working', 'quick-add': 'merged', 'live-updates': 'handed-over' as never, 'offline-ticks': 'queued' }),
      }, { ...handedAll, 'barcode-scanning': 'started', 'quick-add': 'changed' }, {}, { 'barcode-scanning': barcodeChanges, 'quick-add': quickChanges }),
    });
    // Running started work: the change waits for its first version to merge.
    expect(r.text('.plan-waves__card[data-key="barcode-scanning"] .plan-waves__handover')).toEqual(['Changed since you approved it: 1 thing']);
    expect(r.text('.plan-waves__card[data-key="barcode-scanning"] .plan-waves__changes li')).toEqual([
      'What it builds now says One list on a small server that both phones open, and each of you adds…',
    ]);
    const barcodeTick = r.$<HTMLInputElement>('.plan-waves__card[data-key="barcode-scanning"] .plan-waves__tick-box');
    expect([barcodeTick.checked, barcodeTick.getAttribute('aria-label')]).toEqual([true, 'Make the change to Barcode scanning once its first version is merged']);
    expect(r.text('.plan-waves__card[data-key="barcode-scanning"] .plan-waves__tick')).toEqual(["Make the change once it's merged"]);
    // Merged started work: the change goes now.
    expect(r.text('.plan-waves__card[data-key="quick-add"] .plan-waves__handover')).toEqual(['Changed since you approved it: 2 things']);
    expect(r.text('.plan-waves__card[data-key="quick-add"] .plan-waves__changes li')).toEqual([
      'R3 now says Adding takes one scan. (before: Adding takes typing.)',
      'A new step: “Scan it”: You scan it.',
    ]);
    const quickTick = r.$<HTMLInputElement>('.plan-waves__card[data-key="quick-add"] .plan-waves__tick-box');
    expect([quickTick.checked, quickTick.getAttribute('aria-label')]).toEqual([true, 'Make the change to Quick add']);
    expect(r.text('.plan-waves__card[data-key="quick-add"] .plan-waves__tick')).toEqual(['Make the change']);
    // The panel lists every line whole.
    r.$<HTMLButtonElement>('.plan-waves__card[data-key="barcode-scanning"] .plan-waves__open').click();
    const panel = r.$('#plan-waves-panel');
    expect([...panel.querySelectorAll('.plan-waves__changes--panel li')].map((item) => item.textContent)).toEqual([
      `What it builds now says ${goal} (before: Scanning a barcode finds the product)`,
    ]);
    expect(panel.textContent).toContain('Changed since you approved it: 1 thing');
  });

  it('offers Take it out on a dropped heist that started, off by default, names its waiters and same-work heists, and approves with only it ticked', async () => {
    const r = rig();
    r.draw({
      build: buildView({
        approvals: [approval(KEYS)],
        blueprintFile: { path: COPY, current: true },
        dropped: [
          { key: 'export', title: 'Export', entryId: 'e8', started: true, moves: ['quick-add'], sameWork: ['barcode-scanning'], takeOut: false },
          { key: 'share', title: 'Share', entryId: 'e7', started: true, moves: [], sameWork: [], takeOut: false },
        ],
        status: {
          ...status({ 'shared-list': 'merged', 'barcode-scanning': 'merged', 'quick-add': 'merged', 'live-updates': 'merged', 'offline-ticks': 'merged' }),
          heists: [
            ...status({ 'shared-list': 'merged', 'barcode-scanning': 'merged', 'quick-add': 'merged', 'live-updates': 'merged', 'offline-ticks': 'merged' }).heists,
            { ...status({ 'shared-list': 'merged', 'barcode-scanning': 'merged', 'quick-add': 'merged', 'live-updates': 'merged', 'offline-ticks': 'merged' }).heists[0]!, key: 'export', state: 'working', words: 'A minion is building it' },
            { ...status({ 'shared-list': 'merged', 'barcode-scanning': 'merged', 'quick-add': 'merged', 'live-updates': 'merged', 'offline-ticks': 'merged' }).heists[0]!, key: 'share', state: 'merged', words: 'Merged' },
          ],
        },
      }, handedAll),
    });
    const boxes = r.$$('.plan-waves__dropped-item .plan-waves__tick-box') as HTMLInputElement[];
    expect(boxes.map((box) => box.checked)).toEqual([false, false]);
    expect(r.text('.plan-waves__dropped-item[data-key="export"] .plan-waves__dropped-note')).toEqual([
      'It finishes first and is taken out after. To stop it now instead, ask Gru.',
      'Still waited on by Quick add.',
      'Builds the same requirements: Barcode scanning.',
    ]);
    expect(r.text('.plan-waves__dropped-item[data-key="share"] .plan-waves__dropped-note')).toEqual([]);
    expect(r.text('.plan-waves__dropped-item .plan-waves__tick')).toEqual(['Take it out', 'Take it out']);
    // Off by default: nothing ticked, no approval to send.
    expect([r.$('.plan-waves__go').getAttribute('aria-disabled'), r.$('.plan-waves__go').textContent]).toEqual(['true', 'Approve']);
    // Ticked, the sentence over Approve names it on its own.
    boxes[0]!.checked = true;
    boxes[0]!.dispatchEvent(new Event('change'));
    expect(r.text('.plan-waves__sentence')).toEqual(['GC takes Export out of pantry-pal.']);
    expect(r.text('.plan-waves__go')).toEqual(['Approve 1 of 2']);
    expect(r.$('.plan-waves__go').getAttribute('aria-disabled')).toBeNull();
    r.actions.approveBuild.mockResolvedValueOnce({
      approval: approval(['plan.take-out.export']), handedOver: [{ key: 'export', title: 'Export', entryId: 'e-export', state: 'ready' }], cancelled: [], again: false,
      words: 'The build plan for Pantry Pal was approved. GC queued 1 heist: it can start now.',
    });
    r.$('.plan-waves__go').click();
    await r.settle();
    expect(r.actions.approveBuild).toHaveBeenCalledWith({ revision: 3, sha256: 'a'.repeat(64), selected: ['plan.take-out.export'], blueprintFile: true });
  });
});


describe('status and dropped rows after review', () => {
  it('shows an unreadable status as a coral alert, marks cards unknown, and blocks Approve', () => {
    const r = rig();
    const base = status({});
    const unreadable = { ...base, heists: [], summary: { ...base.summary, unreadable: true }, lines: ["GC can't tell how this build stands: ask Gru to look into it."] };
    r.draw({ build: buildView({ status: unreadable }) });
    const alert = r.$('.plan-waves__status-unreadable');
    expect([alert.getAttribute('role'), alert.classList.contains('plan-waves__read-failed'), alert.querySelector('p')?.textContent]).toEqual([
      'alert', true, "GC can't tell how this build stands: ask Gru to look into it.",
    ]);
    expect(r.text('.plan-waves__row')).toEqual(KEYS.map(() => "GC says something this page doesn't know: reload it."));
    expect(r.text('.plan-waves__row').some((words) => words === 'Approved')).toBe(false);
    expect(r.$$('.plan-waves__tick-box')).toHaveLength(0);
    expect([r.$('.plan-waves__go').getAttribute('aria-disabled'), r.$('.plan-waves__why-wait').textContent]).toEqual([
      'true', "GC can't tell how this build stands: ask Gru to look into it.",
    ]);
  });

  it('words a failed follow-up retry as changing that work and shows the version pair beside the handover note', () => {
    const r = rig();
    const base = status({ 'shared-list': 'failed' });
    const built = buildView({
      approvals: [approval(KEYS)],
      blueprintFile: { path: COPY, current: true },
      status: {
        ...base,
        heists: base.heists.map((heist) => (heist.key === 'shared-list'
          ? { ...heist, state: 'failed', words: 'Failed: it was cancelled before a minion started it', changed: "Merged as version 1 read it; version 2's change failed: it was cancelled before a minion started it" }
          : heist)),
      },
    }, { ...handedAll, 'shared-list': 'failed' });
    const view = { ...built, heists: built.heists.map((heist) => (heist.key === 'shared-list' ? { ...heist, base: { id: 'b-shared-list', job: 'merged' } } : heist)) };
    r.draw({ build: view });
    const card = r.$('.plan-waves__card[data-key="shared-list"]');
    expect(card.querySelector('.plan-waves__handover')?.textContent).toBe("Try it again hands the change to a new minion, who changes that work. Merged as version 1 read it; version 2's change failed: it was cancelled before a minion started it.");
    expect(card.querySelector('.plan-waves__tick-box')?.getAttribute('aria-label')).toBe('Try Shared list again: a new minion changes that work');
    r.$<HTMLButtonElement>('.plan-waves__card[data-key="shared-list"] .plan-waves__open').click();
    expect(r.$('#plan-waves-panel .plan-waves__handover').textContent).toBe("Try it again hands the change to a new minion, who changes that work. Merged as version 1 read it; version 2's change failed: it was cancelled before a minion started it.");
    // A live base not merged yet: the change waits for it.
    r.draw({
      build: {
        ...view,
        heists: view.heists.map((heist) => (heist.key === 'shared-list' ? { ...heist, base: { id: 'b-shared-list', job: null } } : heist)),
      },
    });
    expect(r.$('.plan-waves__card[data-key="shared-list"] .plan-waves__handover')?.textContent)
      .toContain('Try it again hands the change to a new minion, who changes that work once it is merged.');
  });

  it('says a stopped heist tried again waits for its running work, or its running take-out, on its card and over Approve (#817)', () => {
    const r = rig();
    const shown = (base: { id: string; job: string | null; takeOut?: true } | null): readonly (string | undefined)[] => {
      const view = buildView({ approvals: [approval(KEYS)], blueprintFile: { path: COPY, current: true }, status: status({ 'shared-list': 'failed' }) }, { ...handedAll, 'shared-list': 'failed' });
      r.draw({ build: { ...view, heists: view.heists.map((heist) => (heist.key === 'shared-list' ? { ...heist, base } : heist)) } });
      const box = r.$<HTMLInputElement>('.plan-waves__card[data-key="shared-list"] .plan-waves__tick-box');
      if (!box.checked) box.click();
      return [r.text('.plan-waves__card[data-key="shared-list"] .plan-waves__handover')[0], r.text('.plan-waves__sentence')[0]];
    };
    const later = 'GC hands Shared list over: it goes to the minions once what it waits for is merged. It comes back as a pull request for you to merge.';
    const now = 'GC hands Shared list to the minions now. It comes back as a pull request for you to merge.';
    expect(shown({ id: 'b', job: 'working' })).toEqual(['Try it again hands the change to a new minion, who changes that work once it is merged.', later]);
    expect(shown({ id: 'b', job: 'merged' })).toEqual(['Try it again hands the change to a new minion, who changes that work.', now]);
    expect(shown({ id: 'out', job: 'working', takeOut: true })).toEqual(['Try it again hands it to a new minion, who starts from the beginning once its earlier version is taken out.', later]);
    expect(shown({ id: 'out', job: 'merged', takeOut: true })).toEqual(['Try it again hands it to a new minion, who starts from the beginning.', now]);
    expect(shown(null)).toEqual(['Try it again hands it to a new minion, who starts from the beginning.', now]);
  });

  it('gates dropped-row copy on the tick and state, and shows take-out progress from status.changed', async () => {
    const r = rig();
    const base = status({});
    const droppedStatus = (key: string, state: HeistState, words: string, changed: string | null = null) => ({
      ...base.heists[0]!, key, state, words, changed, requirements: [], steps: [], waitingOn: [], reason: state === 'failed' ? 'it ended without a pull request to merge' : state === 'held' ? 'Gru parked it: ask Gru why, or to start it again' : null,
      heldBy: state === 'held' ? 'gru' as const : null, jobId: `job-${key}`, prUrl: state === 'ready-to-merge' ? `https://example.com/pantry-pal/pull/${key}` : null,
    });
    r.draw({
      build: buildView({
        approvals: [approval(KEYS)],
        blueprintFile: { path: COPY, current: true },
        dropped: [
          { key: 'sync', title: 'Sync', entryId: 'es', started: true, moves: [], sameWork: [], takeOut: true },
          { key: 'run', title: 'Run', entryId: 'er', started: true, moves: [], sameWork: [], takeOut: false },
          { key: 'wait', title: 'Wait', entryId: 'ew', started: true, moves: [], sameWork: [], takeOut: false },
          { key: 'ready', title: 'Ready', entryId: 'ey', started: true, moves: [], sameWork: [], takeOut: false },
          { key: 'bad', title: 'Bad', entryId: 'eb', started: true, moves: [], sameWork: [], takeOut: false },
          { key: 'held', title: 'Held', entryId: 'eh', started: true, moves: [], sameWork: [], takeOut: false },
          { key: 'doing', title: 'Doing', entryId: 'ed', started: true, moves: [], sameWork: [], takeOut: false },
        ],
        status: {
          ...base,
          heists: [
            ...base.heists,
            droppedStatus('sync', 'queued', 'Queued to take it out for the next free minion', "Merged as version 1 read it; version 2's take-out is queued"),
            droppedStatus('run', 'working', 'A minion is building it'),
            droppedStatus('wait', 'queued', 'Queued for the next free minion'),
            droppedStatus('ready', 'ready-to-merge', 'Ready for you to merge'),
            droppedStatus('bad', 'failed', 'Failed: its job was binned'),
            droppedStatus('held', 'held', 'Held: Gru parked it: ask Gru why, or to start it again'),
            droppedStatus('doing', 'with-perkins', 'With Perkins'),
          ],
        },
      }, handedAll),
    });
    const item = (key: string): HTMLElement => r.$(`.plan-waves__dropped-item[data-key="${key}"]`);
    expect(item('sync').querySelector('.plan-waves__handover')?.textContent).toBe("Merged as version 1 read it; version 2's take-out is queued.");
    expect(item('sync').querySelector('.plan-waves__tick')).toBeNull();
    // Only working, with Perkins and merging say it finishes first.
    for (const key of ['run', 'doing']) expect(item(key).textContent).toContain('It finishes first and is taken out after.');
    for (const key of ['wait', 'ready', 'bad', 'held']) expect(item(key).textContent).not.toContain('It finishes first');
    // Ticking Take it out drops "Unticked, it stays as built." from the row.
    const tick = item('run').querySelector<HTMLInputElement>('.plan-waves__tick-box')!;
    expect(item('run').textContent).toContain('Unticked, it stays as built.');
    tick.checked = true;
    tick.dispatchEvent(new Event('change'));
    expect(item('run').textContent).not.toContain('Unticked, it stays as built.');
    expect(r.text('.plan-waves__sentence')).toEqual(['GC takes Run out of pantry-pal.']);
  });

  it('reads a held rising heist\'s change as sent now, not queued until merge', () => {
    const r = rig();
    const changes = [
      { what: 'R3 now says', now: 'Adding takes one scan.', before: 'Adding takes typing.' },
      { what: 'A new step: “Scan it”', now: 'You scan it.', before: null },
    ];
    const base = buildView({
      approvals: [approval(KEYS)],
      blueprintFile: { path: COPY, current: true },
      status: status({ 'quick-add': 'held' }),
    }, { ...handedAll, 'quick-add': 'started' }, {}, { 'quick-add': changes });
    const view: PlanBuildJson = {
      ...base,
      heists: base.heists.map((heist) => (heist.key === 'quick-add' ? { ...heist, amend: true } : heist)),
      status: {
        ...base.status!,
        heists: base.status!.heists.map((heist) => (heist.key === 'quick-add'
          ? { ...heist, changed: 'Being built as version 3 read it; version 4 changes it: approving sends the change to its held minion now' }
          : heist)),
      },
    };
    r.draw({ build: view });
    const box = r.$<HTMLInputElement>('.plan-waves__card[data-key="quick-add"] .plan-waves__tick-box');
    expect(box.getAttribute('aria-label')).toBe('Send the change to Quick add to its held minion now');
    expect(r.text('.plan-waves__card[data-key="quick-add"] .plan-waves__tick')).toEqual(['Send the change now']);
    expect(r.text('.plan-waves__card[data-key="quick-add"] .plan-waves__handover')).toEqual([
      'Changed since you approved it: 2 things Being built as version 3 read it; version 4 changes it: approving sends the change to its held minion now.',
    ]);
  });

  it('adds status.changed beside a started heist\'s changes note on the card', () => {
    const r = rig();
    const base = status({ 'shared-list': 'working' });
    const view = buildView({
      approvals: [approval(KEYS)],
      blueprintFile: { path: COPY, current: true },
      status: {
        ...base,
        heists: base.heists.map((heist) => (heist.key === 'shared-list'
          ? { ...heist, changed: 'Being built as version 3 read it; version 4 changes it: ticking it queues the change' }
          : heist)),
      },
    }, { ...handedAll, 'shared-list': 'started' }, {}, {
      'shared-list': [{ what: 'What it builds now says', now: 'A new goal.', before: 'An old goal.' }],
    });
    r.draw({ build: view });
    expect(r.text('.plan-waves__card[data-key="shared-list"] .plan-waves__handover')).toEqual([
      'Changed since you approved it: 1 thing Being built as version 3 read it; version 4 changes it: ticking it queues the change.',
    ]);
  });
});

describe('keeping Approve under the pointer', () => {
  it('holds room above the Approve button when a hold goes and scrolls or pads for one that arrives', () => {
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    const originalPoint = Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: document.elementFromPoint });
    const goTop = (): number => (document.querySelector('.plan-waves__holds') !== null ? 526 : 411);
    HTMLElement.prototype.getBoundingClientRect = function rect(): DOMRect {
      const top = this instanceof HTMLElement && this.classList.contains('plan-waves__go') ? goTop() : 0;
      return { top, bottom: top + 24, left: 0, right: 100, width: 100, height: 24, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
    };
    try {
      const answered = [card('data-storage', 'Where does the list live?', 'answered'), card('sign-in', 'How do you two sign in?', 'answered')];
      const open = [...answered, card('extra', 'A new question?', 'open')];
      const view = buildView({ approvals: [approval(KEYS)], blueprintFile: { path: COPY, current: true }, status: status({}) }, { ...handedAll, 'offline-ticks': 'failed' });
      // A hold goes (526 -> 411): the button stays put by holding room above it.
      const r = rig();
      r.draw({ questions: open, build: view });
      const go = r.mount.querySelector<HTMLButtonElement>('.plan-waves__go')!;
      Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => go });
      go.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 50, clientY: 420 }));
      r.draw({ questions: answered, build: view });
      expect(r.mount.querySelector<HTMLElement>('.plan-waves__above-gap')!.style.height).toBe('115px');
      // A hold arrives (411 -> 526): the page gains room to scroll back down.
      const r2 = rig();
      r2.draw({ questions: answered, build: view });
      const go2 = r2.mount.querySelector<HTMLButtonElement>('.plan-waves__go')!;
      Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => go2 });
      go2.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 50, clientY: 420 }));
      r2.draw({ questions: open, build: view });
      expect(r2.mount.querySelector<HTMLElement>('.plan-waves__tail')?.style.height).toBe('115px');
    } finally {
      HTMLElement.prototype.getBoundingClientRect = originalRect;
      Object.defineProperty(document, 'elementFromPoint', originalPoint);
    }
  });
});

describe('GAME DEV profile controls', () => {
  const gameDoc: BlueprintDocument = {
    ...agreed,
    build: {
      heists: agreed.build!.heists.map((heist) => ({
        ...heist,
        profile: heist.key === 'shared-list' ? 'designer' : heist.key === 'offline-ticks' ? 'quick' : 'engineer',
      })),
    },
  };
  const profiles = [
    { profile: 'designer', runtime: 'pi' as const, model: 'astern/astra', thinkingLevel: 'high' },
    { profile: 'engineer', runtime: 'claude-code' as const, model: 'opus', thinkingLevel: 'default' },
    { profile: 'quick', runtime: 'claude-code' as const, model: 'sonnet', thinkingLevel: 'default' },
  ];
  const gameView = (): PlanBuildJson => {
    const base = buildView();
    return {
      ...base,
      gameDev: true,
      profiles,
      heists: base.heists.map((heist) => ({
        ...heist,
        profile: gameDoc.build!.heists.find((entry) => entry.key === heist.key)!.profile!,
      })),
    };
  };

  it('marks the waves GAME DEV, shows each heist profile, and lets the owner override one before approving', async () => {
    const r = rig();
    r.draw({ plan: { ...plan, gameDev: true }, blueprint: revision(3, gameDoc), build: gameView() });
    expect(r.text('.plan-waves__mode')).toEqual(['GAME DEV']);
    const shared = r.$('.plan-waves__card[data-key="shared-list"]');
    const select = shared.querySelector<HTMLSelectElement>('.plan-waves__profile-select')!;
    expect(select.value).toBe('designer');
    expect([...select.options].map((option) => [option.value, option.textContent])).toEqual([
      ['designer', 'designer · pi/astern/astra'],
      ['engineer', 'engineer · claude-code/opus'],
      ['quick', 'quick · claude-code/sonnet'],
    ]);
    expect(r.$<HTMLSelectElement>('.plan-waves__card[data-key="offline-ticks"] .plan-waves__profile-select').value).toBe('quick');
    select.value = 'engineer';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    expect(r.$<HTMLSelectElement>('.plan-waves__card[data-key="shared-list"] .plan-waves__profile-select').value).toBe('engineer');
    r.$('.plan-waves__go').click();
    await r.settle();
    expect(r.actions.approveBuild).toHaveBeenCalledWith({
      revision: 3, sha256: 'a'.repeat(64), selected: KEYS, blueprintFile: true,
      profiles: { 'shared-list': 'engineer' },
    });
  });

  it('lends a board approval the profile picked here, while the heist reads as it did, and forgets it once spent', () => {
    const r = rig();
    r.draw({ plan: { ...plan, gameDev: true }, blueprint: revision(3, gameDoc), build: gameView() });
    const select = r.$<HTMLSelectElement>('.plan-waves__card[data-key="shared-list"] .plan-waves__profile-select');
    select.value = 'quick';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    expect(wavesProfileChoice(plan.id, gameDoc, 'shared-list')).toBe('quick');
    expect(wavesProfileChoice(plan.id, gameDoc, 'offline-ticks')).toBeUndefined();
    // A pick made on a heist Margo has since changed holds no more.
    const changed = { ...gameDoc, build: { heists: gameDoc.build!.heists.map((heist) => (heist.key === 'shared-list' ? { ...heist, goal: `${heist.goal} Now with photos.` } : heist)) } } as typeof gameDoc;
    expect(wavesProfileChoice(plan.id, changed, 'shared-list')).toBeUndefined();
    spendWavesProfileChoices(plan.id, ['shared-list']);
    expect(wavesProfileChoice(plan.id, gameDoc, 'shared-list')).toBeUndefined();
  });

  it('shows the effective profile read-only once the heists are handed over', () => {
    const r = rig();
    r.draw({
      plan: { ...plan, gameDev: true },
      blueprint: revision(3, gameDoc),
      build: {
        ...gameView(),
        heists: buildView({}, handedAll).heists.map((heist) => ({
          ...heist,
          profile: gameDoc.build!.heists.find((entry) => entry.key === heist.key)!.profile!,
        })),
      },
    });
    expect(r.$$('.plan-waves__profile-select')).toHaveLength(0);
    expect(r.text('.plan-waves__profile-chip')).toEqual([
      'Profile: designer · pi/astern/astra',
      'Profile: engineer · claude-code/opus',
      'Profile: engineer · claude-code/opus',
      'Profile: engineer · claude-code/opus',
      'Profile: quick · claude-code/sonnet',
    ]);
  });

  it('reverts a saved override to the Blueprint profile and sends no key for it', async () => {
    const r = rig();
    const saved = buildView();
    r.draw({
      plan: { ...plan, gameDev: true },
      blueprint: revision(3, gameDoc),
      build: {
        ...gameView(),
        heists: saved.heists.map((heist) => ({
          ...heist,
          profile: heist.key === 'shared-list' ? 'quick' : gameDoc.build!.heists.find((entry) => entry.key === heist.key)!.profile!,
        })),
      },
    });
    const select = r.$<HTMLSelectElement>('.plan-waves__card[data-key="shared-list"] .plan-waves__profile-select');
    expect(select.value).toBe('quick');
    select.value = 'designer';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    expect(r.$<HTMLSelectElement>('.plan-waves__card[data-key="shared-list"] .plan-waves__profile-select').value).toBe('designer');
    r.$('.plan-waves__go').click();
    await r.settle();
    expect(r.actions.approveBuild).toHaveBeenCalledWith(expect.objectContaining({ profiles: {} }));
  });

  it('sends overrides only for heists handed over in this approval', async () => {
    const r = rig();
    r.draw({ plan: { ...plan, gameDev: true }, blueprint: revision(3, gameDoc), build: gameView() });
    const offline = r.$<HTMLSelectElement>('.plan-waves__card[data-key="offline-ticks"] .plan-waves__profile-select');
    offline.value = 'engineer';
    offline.dispatchEvent(new Event('change', { bubbles: true }));
    r.$<HTMLInputElement>('.plan-waves__card[data-key="offline-ticks"] .plan-waves__tick-box').checked = false;
    r.$<HTMLInputElement>('.plan-waves__card[data-key="offline-ticks"] .plan-waves__tick-box').dispatchEvent(new Event('change', { bubbles: true }));
    r.$('.plan-waves__go').click();
    await r.settle();
    expect(r.actions.approveBuild).toHaveBeenCalledWith(expect.objectContaining({ profiles: {} }));
  });

  it('shows an older Blueprint revision\'s own profile, not the latest build view\'s override', () => {
    const r = rig();
    r.draw({
      plan: { ...plan, gameDev: true },
      blueprint: revision(3, gameDoc),
      latest: 4,
      build: {
        ...gameView(),
        revision: 4,
        heists: buildView().heists.map((heist) => ({
          ...heist,
          profile: heist.key === 'shared-list' ? 'quick' : gameDoc.build!.heists.find((entry) => entry.key === heist.key)!.profile!,
        })),
      },
    });
    expect(r.$$('.plan-waves__profile-select')).toHaveLength(0);
    expect(r.text('.plan-waves__profile-chip')[0]).toBe('Profile: designer · pi/astern/astra');
  });

  it('clears a kept profile choice when Margo rewrites the heist, with a no-longer-holds line', async () => {
    const r = rig();
    r.draw({ plan: { ...plan, gameDev: true }, blueprint: revision(3, gameDoc), build: gameView() });
    const select = r.$<HTMLSelectElement>('.plan-waves__card[data-key="shared-list"] .plan-waves__profile-select');
    select.value = 'engineer';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    const next: BlueprintDocument = {
      ...gameDoc,
      build: {
        heists: gameDoc.build!.heists.map((heist) => heist.key === 'shared-list' ? { ...heist, goal: 'A changed goal.' } : heist),
      },
    };
    r.draw({ plan: { ...plan, gameDev: true }, blueprint: revision(4, next), build: { ...gameView(), revision: 4 } });
    expect(r.$<HTMLSelectElement>('.plan-waves__card[data-key="shared-list"] .plan-waves__profile-select').value).toBe('designer');
    expect(r.text('.plan-waves__left li').join(' ')).toContain('no longer holds');
    r.$('.plan-waves__go').click();
    await r.settle();
    expect(r.actions.approveBuild).toHaveBeenCalledWith(expect.objectContaining({ profiles: {} }));
  });

  it('offers the profile choice, engineer by default, on a game plan whose Blueprint predates game mode', async () => {
    const r = rig();
    r.draw({
      plan: { ...plan, gameDev: true },
      blueprint: revision(3, agreed),
      build: { ...buildView(), gameDev: true, profiles },
    });
    expect(r.text('.plan-waves__mode')).toEqual(['GAME DEV']);
    expect(r.$$('.plan-waves__profile-missing')).toHaveLength(0);
    expect(r.$$('.plan-waves__profile-select').map((select) => (select as HTMLSelectElement).value)).toEqual(['engineer', 'engineer', 'engineer', 'engineer', 'engineer']);
    expect(r.text('.plan-waves__missing-profiles')[0]).toBe('The Blueprint gives these heists no task profile, so each goes as engineer unless you pick another: Shared list, Barcode scanning, Quick add, Live updates, Offline ticks.');
    expect(r.$('.plan-waves__go').getAttribute('aria-disabled')).toBeNull();
    const shared = r.$<HTMLSelectElement>('.plan-waves__card[data-key="shared-list"] .plan-waves__profile-select');
    shared.value = 'designer';
    shared.dispatchEvent(new Event('change', { bubbles: true }));
    r.$('.plan-waves__go').click();
    await r.settle();
    expect(r.actions.approveBuild).toHaveBeenCalledWith(expect.objectContaining({
      profiles: { 'shared-list': 'designer', 'barcode-scanning': 'engineer', 'quick-add': 'engineer', 'live-updates': 'engineer', 'offline-ticks': 'engineer' },
    }));
  });

  it('needs no profile on heists handed over before game mode and offers one on the rest', async () => {
    const r = rig();
    const handed = { 'shared-list': 'handed-over' as const, 'barcode-scanning': 'handed-over' as const };
    r.draw({
      plan: { ...plan, gameDev: true },
      blueprint: revision(3, agreed),
      build: { ...buildView({}, handed), gameDev: true, profiles },
    });
    expect(r.$$('.plan-waves__profile-select')).toHaveLength(3);
    expect(r.text('.plan-waves__card[data-key="shared-list"] .plan-waves__profile-chip')).toEqual(['No task profile: handed over before game mode']);
    expect(r.text('.plan-waves__missing-profiles')[0]).toContain(': Quick add, Live updates, Offline ticks.');
    r.$('.plan-waves__go').click();
    await r.settle();
    expect(r.actions.approveBuild).toHaveBeenCalledWith(expect.objectContaining({
      profiles: { 'quick-add': 'engineer', 'live-updates': 'engineer', 'offline-ticks': 'engineer' },
    }));
  });

  it('keeps the profile picked on a heist left unticked for the next approval', async () => {
    const r = rig();
    r.draw({ plan: { ...plan, gameDev: true }, blueprint: revision(3, gameDoc), build: gameView() });
    const offline = r.$<HTMLSelectElement>('.plan-waves__card[data-key="offline-ticks"] .plan-waves__profile-select');
    offline.value = 'designer';
    offline.dispatchEvent(new Event('change', { bubbles: true }));
    const shared = r.$<HTMLSelectElement>('.plan-waves__card[data-key="shared-list"] .plan-waves__profile-select');
    shared.value = 'quick';
    shared.dispatchEvent(new Event('change', { bubbles: true }));
    r.$<HTMLInputElement>('.plan-waves__card[data-key="offline-ticks"] .plan-waves__tick-box').checked = false;
    r.$<HTMLInputElement>('.plan-waves__card[data-key="offline-ticks"] .plan-waves__tick-box').dispatchEvent(new Event('change', { bubbles: true }));
    r.$('.plan-waves__go').click();
    await r.settle();
    expect(r.actions.approveBuild).toHaveBeenCalledWith(expect.objectContaining({ profiles: { 'shared-list': 'quick' } }));
    // The next read: everything but Offline ticks handed over.
    const handed = Object.fromEntries(KEYS.filter((key) => key !== 'offline-ticks').map((key) => [key, 'handed-over' as const]));
    const next = buildView({}, handed);
    r.draw({
      plan: { ...plan, gameDev: true },
      blueprint: revision(3, gameDoc),
      build: { ...gameView(), heists: next.heists.map((heist) => ({ ...heist, profile: heist.key === 'shared-list' ? 'quick' : gameDoc.build!.heists.find((entry) => entry.key === heist.key)!.profile! })) },
    });
    expect(r.$<HTMLSelectElement>('.plan-waves__card[data-key="offline-ticks"] .plan-waves__profile-select').value).toBe('designer');
    r.actions.approveBuild.mockClear();
    r.$('.plan-waves__go').click();
    await r.settle();
    expect(r.actions.approveBuild).toHaveBeenCalledWith(expect.objectContaining({ profiles: { 'offline-ticks': 'designer' } }));
  });

  it('says "not installed" beside a profile whose runtime CLI GC did not find', () => {
    const r = rig();
    const missing = profiles.map((choice) => (choice.runtime === 'pi' ? { ...choice, installed: false as const } : choice));
    r.draw({ plan: { ...plan, gameDev: true }, blueprint: revision(3, gameDoc), build: { ...gameView(), profiles: missing } });
    const select = r.$<HTMLSelectElement>('.plan-waves__card[data-key="shared-list"] .plan-waves__profile-select');
    expect([...select.options].map((option) => option.textContent)).toEqual([
      'designer · pi/astern/astra · not installed',
      'engineer · claude-code/opus',
      'quick · claude-code/sonnet',
    ]);
    // Read-only once handed over: the chip says it too.
    r.draw({
      plan: { ...plan, gameDev: true },
      blueprint: revision(3, gameDoc),
      build: { ...gameView(), profiles: missing, heists: buildView({}, handedAll).heists.map((heist) => ({ ...heist, profile: gameDoc.build!.heists.find((entry) => entry.key === heist.key)!.profile! })) },
    });
    expect(r.text('.plan-waves__profile-chip')[0]).toBe('Profile: designer · pi/astern/astra · not installed');
  });

  it('leaves a software plan waves without any GAME DEV or profile wrapper', () => {
    const r = rig();
    r.draw();
    expect(r.$$('.plan-waves__mode')).toHaveLength(0);
    expect(r.$$('.plan-waves__profile')).toHaveLength(0);
    expect(r.$$('.plan-waves__profile-select')).toHaveLength(0);
    expect(r.$$('.plan-waves__profile-missing')).toHaveLength(0);
  });
});
