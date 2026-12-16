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
import { wavesPart } from './plan-waves.js';

/**
 * The waves view (#693 phase 3): the build plan as columns of heists,
 * Approve at the top with its sentence, ticks and refusals, what each heist
 * is now on its card, and a panel per heist.
 */

afterEach(() => {
  document.body.replaceChildren();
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
    planned: 'Not approved yet', waiting: 'Waiting on Shared list', queued: 'Waiting for a free minion', working: 'A minion is building it',
    'with-perkins': 'Perkins is checking it', 'ready-to-merge': 'Ready for you to merge', merging: 'Merging', merged: 'Merged', failed: 'It stopped', held: 'Held by you',
  };
  const heists = KEYS.map((key) => {
    const state = states[key] ?? 'planned';
    return {
      key, state, requirements: [], steps: [], words: said[key] ?? words[state], waitingOn: [], reason: state === 'failed' ? 'The checks failed three times.' : null,
      heldBy: null, jobId: null, prUrl: state === 'ready-to-merge' ? 'https://example.com/pantry-pal/pull/1' : null, revision: state === 'planned' ? null : 3,
      changed: null,
    };
  });
  const count = (state: HeistState): number => heists.filter((heist) => heist.state === state).length;
  return { heists, requirements: [], steps: [], summary: { total: 5, merged: count('merged'), ready: count('ready-to-merge'), failed: count('failed'), held: count('held'), started: heists.some((heist) => heist.state !== 'planned'), unreadable: false, approvable: false }, lines: [] };
}

const COPY = '.gru-command/plans/pantry-pal-01234567.md';
const COPY_SENTENCE = 'GC also puts this version of the Blueprint in pantry-pal.';

/** GC's build view of version 3; `handovers`: how each heist stands, new by default. */
function buildView(input: Partial<PlanBuildJson> = {}, handovers: Readonly<Record<string, PlanHandover>> = {}, moves: Readonly<Record<string, readonly string[]>> = {}): PlanBuildJson {
  return {
    planId: plan.id, revision: 3, shape: 'agreed', sha256: 'a'.repeat(64), repo: 'pantry-pal', holds: [], limits: [],
    heists: agreed.build!.heists.map((heist) => ({ key: heist.key, title: heist.title, handover: handovers[heist.key] ?? 'new', entry: null, moves: moves[heist.key] ?? [] })),
    dropped: [], blueprintFile: { path: COPY, current: false }, approvals: [], status: status({}), ...input,
  };
}

function approval(selected: readonly string[]): PlanBuildApprovalJson {
  return { approvalId: 'v3-1', planId: plan.id, revision: 3, sha256: 'a'.repeat(64), selected, moved: [], cancelled: [], blueprintFile: true, repo: 'pantry-pal', approvedAt: 't' };
}

const handedAll = Object.fromEntries(KEYS.map((key) => [key, 'handed-over' as const]));

interface Rig {
  readonly mount: HTMLElement;
  readonly part: BlueprintPartHandle;
  readonly actions: BlueprintActions & { readonly approveBuild: ReturnType<typeof vi.fn>; readonly say: ReturnType<typeof vi.fn>; readonly openDeckAt: ReturnType<typeof vi.fn> };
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
    approveBuild: vi.fn(async (input: PlanBuildApproveInput): Promise<PlanBuildApprovedJson> => ({
      approval: approval(input.selected),
      handedOver: input.selected.map((key, index) => ({ key, title: agreed.build!.heists.find((heist) => heist.key === key)!.title, entryId: `e${index}`, state: 'queued' })),
      cancelled: [], again: false, words: 'The build plan for Pantry Pal was approved on the Plan page.',
    })),
  };
  const showStep = vi.fn(() => true);
  const part = wavesPart(mount);
  let last: BlueprintView = {
    plan, blueprint: revision(3, agreed), questions: [card('data-storage', 'Where does the list live?', 'answered'), card('sign-in', 'How do you two sign in?', 'answered')],
    marks: [], actions, build: buildView(), turn: 'idle', showStep,
  };
  return {
    mount, part, actions, showStep,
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
    // The card's button is its title; what it builds and why it waits describe it.
    const open = quick.querySelector<HTMLElement>('.plan-waves__open')!;
    expect(document.getElementById(open.getAttribute('aria-describedby')!)?.textContent).toContain('After Shared list and Barcode scanning');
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
    expect(r.text('.plan-waves__sentence')).toEqual([`GC starts 2 heists now and the other 3 as they become free to start, in pantry-pal. ${COPY_SENTENCE}`]);
    expect(r.$$('.plan-waves__tick-box').map((box) => (box as HTMLInputElement).checked)).toEqual([true, true, true, true, true]);
    // The Blueprint's copy goes in too, on by default, its place shown.
    expect([r.$<HTMLInputElement>('.plan-waves__copy-box').checked, r.$('.plan-waves__copy-tick').textContent, r.$('.plan-waves__path').textContent])
      .toEqual([true, 'Put the Blueprint in pantry-pal too', `at ${COPY}, for the minions and for you to read there. Anyone who can see the repository can read it.`]);
    expect(r.$('.plan-waves__approve').classList.contains('is-ready')).toBe(true);
    const go = r.$<HTMLButtonElement>('.plan-waves__go');
    expect([go.textContent, go.getAttribute('aria-disabled')]).toEqual(['Approve', null]);
    go.click();
    await r.settle();
    expect(r.actions.approveBuild).toHaveBeenCalledWith({ revision: 3, sha256: 'a'.repeat(64), selected: KEYS, blueprintFile: true });
    expect(r.text('.plan-waves__approved')).toEqual(['Approved: 5 heists are with the minions now. Each card says how its heist goes.']);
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
    expect(r.text('.plan-waves__sentence')).toEqual([`GC starts Barcode scanning now, in pantry-pal. ${COPY_SENTENCE}`]);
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
    let box = await refuse(new PlanClientError('build_interrupted', 'GC was interrupted while handing the heists to the minions: approve again with the same ticks to finish. Nothing is handed over twice.', 503));
    expect([box.getAttribute('role'), box.querySelector('.plan-waves__refusal-words')?.textContent]).toEqual(['alert', 'GC was interrupted while handing the heists to the minions: approve again with the same ticks to finish. Nothing is handed over twice.']);
    r.$('[data-focus="again"]').click();
    await r.settle();
    expect(r.actions.approveBuild).toHaveBeenCalledTimes(2);
    expect(r.$$('.plan-waves__refusal')).toHaveLength(0);

    r.draw();
    box = await refuse(new PlanClientError('build_held', '“How do you two sign in?” waits for your answer, and it holds Barcode scanning.', 409, { holds: [{ key: 'sign-in', reason: 'waiting', heists: ['barcode-scanning'], steps: [], wholePlan: false }] }));
    r.$('[data-focus="refusal-answer"]').click();
    expect(r.actions.openDeckAt).toHaveBeenCalledWith('sign-in');

    box = await refuse(new PlanClientError('build_stale', 'Margo wrote version 4 after version 3, the one you read: she changed Live updates. Read version 4, then approve it.', 409, { revision: 4, changes: [] }));
    expect(box.textContent).toBe('Margo wrote version 4 after version 3, the one you read: she changed Live updates. Read version 4, then approve it.The build plan below is the newest version now: read it, then approve it.');

    for (const code of ['build_started', 'build_overtaken']) {
      box = await refuse(new PlanClientError(code, 'Quick add is already being built: read the plan again, then approve.', 409));
      expect(box.querySelector('.plan-waves__refusal-next')?.textContent).toBe('The build plan below says how each heist stands now: read it, then approve what is left.');
    }
    box = await refuse(new PlanClientError('build_selection', 'Quick add waits on Barcode scanning: tick Barcode scanning too, or approve it first.', 409));
    expect([box.textContent, box.querySelector('button')]).toEqual(['Quick add waits on Barcode scanning: tick Barcode scanning too, or approve it first.', null]);

    box = await refuse(new PlanClientError('planner_working', 'Margo is working on Invoice export right now. Approve once she has finished, so the plan you approve is the one you read.', 409));
    expect(box.querySelector('button')).toBeNull();

    box = await refuse(new PlanClientError('plan_unreachable', 'GC did not answer: offline'));
    expect(box.querySelector('[data-focus="again"]')?.textContent).toBe('Try again');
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
    expect(r.text('.plan-waves__row')).toEqual(['Merged', 'Ready for you to merge ↗', 'Waiting for you to merge Barcode scanning', 'Perkins is checking it', 'Waiting on Live updates']);
    expect(r.$$('.plan-waves__card').map((node) => node.dataset['tone'])).toEqual(['done', 'you', 'quiet', 'perkins', 'quiet']);
    const link = r.$<HTMLAnchorElement>('.plan-waves__pr');
    expect([link.href, link.getAttribute('aria-label')]).toEqual(['https://example.com/pantry-pal/pull/1', 'Ready for you to merge: open the pull request for Barcode scanning']);
    expect(r.$('.plan-waves__sum').textContent).toBe('1 of 5 merged');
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
    expect(r.text('.plan-waves__approve .plan-waves__approved')).toEqual(['Approved: Shared list, Barcode scanning and Quick add are with the minions now. Each card says how its heist goes.']);
    expect(r.$$('.plan-waves__tick-box').map((node) => node.closest<HTMLElement>('.plan-waves__card')!.dataset['key'])).toEqual(['live-updates', 'offline-ticks']);
    expect(r.text('.plan-waves__sentence')).toEqual(['GC starts 2 heists as they become free to start, in pantry-pal.']);
  });

  it('says "Approved" only for the moment after the press: it goes once a heist it handed over moves on, and never comes back', async () => {
    const r = rig();
    r.draw();
    r.$('.plan-waves__go').click();
    await r.settle();
    const after = (states: Readonly<Record<string, HeistState>>): void =>
      r.draw({ build: buildView({ approvals: [approval(KEYS)], blueprintFile: { path: COPY, current: true }, status: status(states) }, handedAll) });
    const words = ['Approved: 5 heists are with the minions now. Each card says how its heist goes.'];
    // The status has not heard of the approval yet: it still reads as at the press.
    after({});
    expect(r.text('.plan-waves__approved')).toEqual(words);
    const queued = { 'shared-list': 'queued', 'barcode-scanning': 'queued', 'quick-add': 'waiting', 'live-updates': 'waiting', 'offline-ticks': 'waiting' } as const;
    after(queued);
    expect(r.text('.plan-waves__approved')).toEqual(words);
    after({ ...queued, 'shared-list': 'working' });
    expect([r.$$('.plan-waves__approved').length, r.$$('.plan-waves__approved-gap').length]).toEqual([0, 0]);
    after(queued);
    expect(r.$$('.plan-waves__approved')).toHaveLength(0);
  });

  it('keeps the place "Approved" leaves empty while the pointer is on the build plan, so nothing moves under it, until the pointer leaves', async () => {
    const r = rig();
    r.draw();
    r.$('.plan-waves__go').click();
    await r.settle();
    const root = r.$('.plan-waves');
    root.dispatchEvent(new Event('pointerenter'));
    r.draw({ build: buildView({ approvals: [approval(KEYS)], blueprintFile: { path: COPY, current: true }, status: status({ 'shared-list': 'working' }) }, handedAll) });
    expect([r.$$('.plan-waves__approved').length, r.$$('.plan-waves__approved-gap').length, r.$('.plan-waves__approved-gap').getAttribute('aria-hidden')]).toEqual([0, 1, 'true']);
    root.dispatchEvent(new Event('pointerleave'));
    expect(r.$$('.plan-waves__approved-gap')).toHaveLength(0);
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
  it('ticks what changed since, leaves a heist being built or one that stopped to the owner, brings along what a ticked one waits on, and says what each means', async () => {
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
    expect(['shared-list', 'offline-ticks'].map((key) => row(key).textContent)).toEqual(['Merged', 'Waiting for a free minion']);
    const box = (key: string): HTMLInputElement => row(key).querySelector<HTMLInputElement>('.plan-waves__tick-box')!;
    // Quick add changed, but waits on Barcode scanning, which is being built as it read before: it is not ticked alone.
    expect(['barcode-scanning', 'quick-add', 'live-updates'].map((key) => [row(key).textContent, box(key).checked, box(key).getAttribute('aria-label')])).toEqual([
      ['Build it again after', false, 'Build Barcode scanning again as it reads now, after the version being built'],
      ['Build the new version', false, 'Build Quick add as it reads now, in place of the version you approved'],
      ['Try it again', false, 'Hand Live updates over again'],
    ]);
    expect(r.text('.plan-waves__handover')).toEqual([
      'Changed since it started: the version being built finishes as you approved it.',
      'Changed since you approved it.',
      'The checks failed three times.',
    ]);
    expect(r.$('.plan-waves__card[data-key="live-updates"]').dataset['tone']).toBe('stopped');
    expect(r.text('.plan-waves__left li')).toEqual(['Quick add changed since you approved it: left unticked, it is built as you approved it.']);
    expect([r.$('.plan-waves__go').textContent, r.$('.plan-waves__why-wait').textContent]).toEqual(['Approve', 'Tick at least one heist to approve it.']);
    // Ticking it brings along what it waits on.
    box('quick-add').checked = true;
    box('quick-add').dispatchEvent(new Event('change'));
    expect([box('barcode-scanning').checked, r.$('.plan-waves__go').textContent, r.text('.plan-waves__left li')]).toEqual([true, 'Approve 2 of 3', []]);
    expect(r.text('.plan-waves__sentence')).toEqual(['GC starts Quick add as it becomes free to start, in pantry-pal. GC also builds Barcode scanning again as it reads now, once the version being built finishes.']);
    // Handing one over again takes along what waits on its old entry.
    box('live-updates').checked = true;
    box('live-updates').dispatchEvent(new Event('change'));
    expect(r.text('.plan-waves__left li')).toEqual(['GC hands Offline ticks over again too: it waits on Live updates.']);
    expect(r.text('.plan-waves__sentence')).toEqual(['GC starts Live updates now and Quick add as it becomes free to start, in pantry-pal. GC also builds Barcode scanning again as it reads now, once the version being built finishes.']);
    // Leaving out what it waits on leaves it out too.
    box('barcode-scanning').checked = false;
    box('barcode-scanning').dispatchEvent(new Event('change'));
    expect([box('quick-add').checked, r.text('.plan-waves__left li')]).toEqual([false, [
      'Quick add changed since you approved it: left unticked, it is built as you approved it.',
      'GC hands Offline ticks over again too: it waits on Live updates.',
    ]]);
    r.$('.plan-waves__go').click();
    await r.settle();
    expect(r.actions.approveBuild).toHaveBeenCalledWith({ revision: 3, sha256: 'a'.repeat(64), selected: ['live-updates'], blueprintFile: true });
  });

  it('says what this version dropped, cancels one not started with the approval, and approves with nothing ticked when that is all', async () => {
    const r = rig();
    r.draw({
      build: buildView({
        approvals: [approval(KEYS)],
        blueprintFile: { path: COPY, current: true },
        dropped: [{ key: 'sync', title: 'Sync', entryId: 'e9', started: false }, { key: 'export', title: 'Export', entryId: 'e8', started: true }],
        status: { ...status({}), heists: [...status({}).heists, { ...status({}).heists[0]!, key: 'export', state: 'working', words: 'A minion is building it' }] },
      }, handedAll),
    });
    expect(r.text('.plan-waves__dropped-item')).toEqual([
      'Sync — Approved before, not started. The next approval cancels it.',
      'Export — A minion is building it. It finishes as you approved it.',
    ]);
    expect(r.$$('.plan-waves__tick-box')).toHaveLength(0);
    expect([r.text('.plan-waves__sentence'), r.$('.plan-waves__go').getAttribute('aria-disabled')]).toEqual([['GC cancels Sync, which this version no longer has.'], null]);
    r.actions.approveBuild.mockResolvedValueOnce({ approval: approval([]), handedOver: [], cancelled: [{ key: 'sync', title: 'Sync', entryId: 'e9' }], again: false, words: '' });
    r.$('.plan-waves__go').click();
    await r.settle();
    expect(r.actions.approveBuild).toHaveBeenCalledWith({ revision: 3, sha256: 'a'.repeat(64), selected: [], blueprintFile: true });
    expect(r.text('.plan-waves__approved')).toEqual(['Approved. GC cancelled Sync. Each card says how its heist goes.']);
    // An entry replaced by a new one is handed over, not cancelled, in the owner's words.
    r.actions.approveBuild.mockResolvedValueOnce({
      approval: approval(['live-updates']),
      handedOver: [{ key: 'live-updates', title: 'Live updates', entryId: 'e1', state: 'queued' }, { key: 'offline-ticks', title: 'Offline ticks', entryId: 'e2', state: 'queued' }],
      cancelled: [{ key: 'offline-ticks', title: 'Offline ticks', entryId: 'e0' }, { key: 'sync', title: 'Sync', entryId: 'e9' }], again: false, words: '',
    });
    r.$('.plan-waves__go').click();
    await r.settle();
    expect(r.text('.plan-waves__approved')).toEqual(['Approved: Live updates and Offline ticks are with the minions now. GC cancelled Sync. Each card says how its heist goes.']);
  });

  it('says an approval sent again finished what was cut off and handed nothing over twice', async () => {
    const r = rig();
    r.draw();
    r.actions.approveBuild.mockResolvedValueOnce({ approval: approval(KEYS), handedOver: [], cancelled: [], again: true, words: '' });
    r.$('.plan-waves__go').click();
    await r.settle();
    expect(r.text('.plan-waves__approved')).toEqual(['Approved again: GC finished what was cut off, and handed nothing over twice. Each card says how its heist goes.']);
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
    expect(r.text('.plan-waves__sentence')).toEqual(['GC starts 2 heists now and Quick add as it becomes free to start, in pantry-pal.']);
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
    expect(r.text('#plan-waves-panel .plan-waves__p-state')).toEqual(['It stopped']);
    // Its reason once, not again as the card's note.
    expect(r.$('#plan-waves-panel').textContent?.split('The checks failed three times.')).toHaveLength(2);
  });
});

describe('the large view', () => {
  it('lifts the waves over the page in a dialog, keeps their place, and Escape puts them back with the focus on See it large', () => {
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
});
