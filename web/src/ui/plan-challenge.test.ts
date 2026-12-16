// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseBlueprintDocument } from '../../../src/plans/blueprint-doc.js';
import type { PlanFinding, PlanHelperReader, PlanHelperRun } from '../../../src/plans/challenge.js';
import { PlanClientError, type PlanBlueprintJson, type PlanRecordJson, type PlanViewQuestionJson } from '../lib/plan-client.js';
import { CHALLENGE_FLY_MS, CHALLENGE_STAMP_MS, ChallengePanel, type ChallengeActions, type ChallengeView } from './plan-challenge.js';

/**
 * Challenge on the page (#693 phase 4, look B): Challenge it says who
 * reads and what it costs before it starts; readers at work with Stop; one
 * finding at a time, sorted with Send to Margo or Not a problem (keys 1 and
 * 2); what readers that did not finish ran into. Each write holds its
 * buttons (never disabling the one with the focus), ignores a second press,
 * and then puts the focus where the owner goes next; a refusal is said in
 * the page's words.
 */

const document2 = parseBlueprintDocument({
  sections: { what: 'A shared list.', who: 'Two people.', done: 'Nobody buys a double for a month.', scope: 'The list.' },
  requirements: [{ id: 'R4', text: 'Ticking off works with no signal and catches up later.' }],
  assumptions: [],
  ideas: [],
}, { previous: null, cards: [] });

const record = (status: PlanRecordJson['status'] = 'planning'): PlanRecordJson => ({
  id: 'plan-0123456789ab', name: 'Pantry Pal', repo: null, status, blueprintRevision: 2, createdAt: 't', updatedAt: 't',
});
const blueprint: PlanBlueprintJson = { planId: 'plan-0123456789ab', revision: 2, createdAt: 't', format: 2, document: document2 };

const reader = (state: PlanHelperReader['state'], name: PlanHelperReader['reader'] = 'skeptic', detail: string | null = null): PlanHelperReader => ({
  reader: name, state, detail, endedAt: state === 'waiting' || state === 'reading' ? null : 't',
});
const found = (id: string, more: Partial<PlanFinding> = {}): PlanFinding => ({
  id, reader: 'skeptic', weight: 'look', says: `Finding ${id}.`, sorted: null, on: { part: 'section', key: 'who', quote: null, occurrence: null }, ...more,
});
const run = (readers: readonly PlanHelperReader[], findings: readonly PlanFinding[] = []): PlanHelperRun => ({
  id: 'H1', kind: 'challenge', revision: 2, startedAt: 't', readers, findings, running: readers.some((one) => one.endedAt === null),
});

/** Every write waits until the test says how it went. */
function actions(): ChallengeActions & { readonly calls: string[]; finish: () => void; refuse: (error: unknown) => void } {
  const calls: string[] = [];
  const pending = (call: string): Promise<void> => new Promise<void>((resolve, reject) => {
    calls.push(call);
    out.finish = resolve;
    out.refuse = reject;
  });
  const out = {
    calls,
    finish: (): void => {},
    refuse: (_error: unknown): void => {},
    start: () => pending('start'),
    stop: (id: string) => pending(`stop ${id}`),
    sort: (finding: string, how: 'note' | 'dropped') => pending(`sort ${finding} ${how}`),
    showNotes: () => { calls.push('notes'); },
  };
  return out;
}

function viewOf(act: ChallengeActions, helpers: readonly PlanHelperRun[] = [], more: Partial<ChallengeView> = {}): ChallengeView {
  return { plan: record(), blueprint, questions: [] as readonly PlanViewQuestionJson[], helpers, unreadableHelpers: 0, actions: act, ...more };
}

function mount(view: ChallengeView): ChallengePanel {
  const panel = new ChallengePanel();
  document.body.append(panel.head, panel.stage);
  panel.update(view);
  return panel;
}

const settle = async (): Promise<void> => { await vi.advanceTimersByTimeAsync(0); };
const focus = (): string => {
  const active = document.activeElement as HTMLElement | null;
  return active?.dataset['focus'] ?? active?.dataset['finding'] ?? active?.id ?? '';
};
const pressed = (label: string): HTMLButtonElement => {
  const found = [...document.querySelectorAll<HTMLButtonElement>('button')].find((candidate) => candidate.textContent === label);
  if (found === undefined) throw new Error(`no button "${label}"`);
  return found;
};
const text = (selector: string): string => document.querySelector(selector)?.textContent ?? '';

function reduceMotion(reduce: boolean): void {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: (query: string) => ({ matches: reduce && query === '(prefers-reduced-motion: reduce)', media: query }),
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  reduceMotion(true);
});

afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe('plan challenge: Challenge it', () => {
  it('shows only on the latest Blueprint document of a plan being planned, says who reads, what they never see and what it costs before Start, and Not now puts the focus back', () => {
    const act = actions();
    const panel = mount(viewOf(act, [], { plan: record('archived') }));
    expect(panel.head.children).toHaveLength(0);
    panel.update(viewOf(act, [], { blueprint: null }));
    expect(panel.head.children).toHaveLength(0);
    panel.update(viewOf(act, [], { blueprint: { planId: 'plan-0123456789ab', revision: 1, createdAt: 't', format: 1, body: '# Old' } }));
    expect(panel.head.children).toHaveLength(0);
    panel.update(viewOf(act));
    pressed('Challenge it').click();
    expect([text('.plan-challenge__what'), text('.plan-challenge__fine'), pressed('Challenge it').getAttribute('aria-expanded'), focus()]).toEqual([
      'The skeptic looks for what could go wrong in version 2.',
      'They read the Blueprint, your decisions and the repository, never your conversation or your notes. It uses the same account as Margo, about as much as one review of a pull request, and takes a few minutes (a reader stops at 8).',
      'true', 'start',
    ]);
    pressed('Not now').click();
    expect([document.querySelector('.plan-challenge__ask'), focus()]).toEqual([null, 'go']);
  });

  it('starts once however often Start is pressed, holds its buttons (Not now and Challenge it too) while it runs, and then puts the focus on Stop', async () => {
    const act = actions();
    const panel = mount(viewOf(act));
    pressed('Challenge it').click();
    pressed('Start').click();
    pressed('Start').click();
    expect([act.calls, focus(), pressed('Start').getAttribute('aria-disabled'), pressed('Start').disabled, pressed('Not now').getAttribute('aria-disabled')]).toEqual([
      ['start'], 'start', 'true', false, 'true',
    ]);
    // Challenge it and Not now are held too: the ask stays while Start runs.
    pressed('Not now').click();
    pressed('Challenge it').click();
    expect([pressed('Challenge it').getAttribute('aria-disabled'), document.querySelector('.plan-challenge__ask') !== null]).toEqual(['true', true]);
    // GC reads the plan again before the write resolves: the run is there.
    panel.update(viewOf(act, [run([reader('waiting')])]));
    act.finish();
    await settle();
    expect([text('#plan-challenge-working'), focus(), document.querySelector('.plan-challenge__ask')]).toEqual(['The skeptic waits for a turn', 'stop', null]);
  });

  it('says a refused Start in the page\'s words, and the focus stays on Start', async () => {
    const act = actions();
    mount(viewOf(act));
    pressed('Challenge it').click();
    pressed('Start').click();
    act.refuse(new PlanClientError('plan_unreachable', 'Failed to fetch'));
    await settle();
    expect([text('.plan-challenge__status'), focus()]).toEqual(['GC did not answer. Check the connection and try again.', 'start']);
    pressed('Start').click();
    act.refuse(new PlanClientError('helper_busy', 'plan "plan-0123456789ab" has a Challenge still reading'));
    await settle();
    expect(text('.plan-challenge__status')).toBe('This plan has a Challenge still reading');
  });
});

describe('plan challenge: readers at work', () => {
  it('says how many read, and Stop holds while it runs, then puts the focus on Challenge it', async () => {
    const act = actions();
    const panel = mount(viewOf(act, [run([reader('reading'), reader('waiting', 'newcomer')])]));
    expect(text('#plan-challenge-working')).toBe('The skeptic is reading');
    pressed('Stop').focus();
    pressed('Stop').click();
    pressed('Stop').click();
    expect([act.calls, focus(), pressed('Stop').getAttribute('aria-disabled')]).toEqual([['stop H1'], 'stop', 'true']);
    panel.update(viewOf(act, [run([reader('stopped'), reader('stopped', 'newcomer')])]));
    act.finish();
    await settle();
    expect([document.querySelector('#plan-challenge-working'), focus()]).toEqual([null, 'go']);
  });
});

describe('plan challenge: one finding at a time', () => {
  const three = [
    found('F1', { weight: 'sink', says: 'Newest wins, but newest by when a tick was made or when it arrives?', on: { part: 'requirement', key: 'R4', quote: 'catches up later', occurrence: 1 } }),
    found('F2'),
    found('F3', { reader: 'newcomer' }),
  ];
  const sorted = (ids: readonly string[], how: 'note' | 'dropped' = 'note'): readonly PlanFinding[] =>
    three.map((one) => (ids.includes(one.id) ? { ...one, sorted: { how, note: how === 'note' ? 'N1' : null, at: 't' } } : one));

  it('shows who found it, how much it weighs, what they found and its words on their line, with Send to Margo and Not a problem', () => {
    mount(viewOf(actions(), [run([reader('done'), reader('done', 'newcomer')], three)]));
    const card = document.querySelector<HTMLElement>('.plan-challenge__card')!;
    expect([
      text('.plan-challenge__card .lbl'),
      [...card.querySelectorAll('.plan-challenge__chips .pp-chip')].map((chip) => [chip.textContent, chip.classList.contains('pp-chip--alert')]),
      text('.plan-challenge__says'), text('.plan-challenge__line'), text('.plan-challenge__mark'),
      [...card.querySelectorAll('button')].map((one) => one.textContent),
    ]).toEqual([
      'Challenge · 1 of 3', [['The skeptic', false], ['could sink it', true]],
      'Newest wins, but newest by when a tick was made or when it arrives?', 'Ticking off works with no signal and catches up later.', 'catches up later',
      ['Send to Margo', 'Not a problem'],
    ]);
  });

  it('sorts each once however often it is pressed, by key too, holds its buttons meanwhile, puts the focus on the next card, and ends with how they were sorted', async () => {
    const act = actions();
    const readers = [reader('done'), reader('done', 'newcomer')];
    const panel = mount(viewOf(act, [run(readers, three)]));
    const card = document.querySelector<HTMLElement>('.plan-challenge__card')!;
    card.focus();
    card.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true }));
    card.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true }));
    pressed('Not a problem').click();
    expect([act.calls, pressed('Send to Margo').getAttribute('aria-disabled'), pressed('Send to Margo').disabled]).toEqual([['sort F1 note'], 'true', false]);
    panel.update(viewOf(act, [run(readers, sorted(['F1']))]));
    act.finish();
    await settle();
    expect([text('.plan-challenge__card .lbl'), focus()]).toEqual(['Challenge · 2 of 3', 'F2']);
    pressed('Not a problem').click();
    panel.update(viewOf(act, [run(readers, sorted(['F1', 'F2']).map((one) => (one.id === 'F2' ? { ...one, sorted: { how: 'dropped', note: null, at: 't' } } : one)))]));
    act.finish();
    await settle();
    document.querySelector<HTMLElement>('.plan-challenge__card')!.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true }));
    panel.update(viewOf(act, [run(readers, three.map((one) => ({ ...one, sorted: { how: one.id === 'F1' ? 'note' : 'dropped', note: one.id === 'F1' ? 'N1' : null, at: 't' } })))]));
    act.finish();
    await settle();
    expect([act.calls, text('.plan-challenge__end'), focus()]).toEqual([
      ['sort F1 note', 'sort F2 dropped', 'sort F3 dropped'], 'Challenge: all sorted1 with your notes, not sent yet · 2 not a problemGo to your notes', 'away',
    ]);
    // What went to Margo is not sent yet: the end leads to Your notes.
    pressed('Go to your notes').click();
    expect([document.querySelector('.plan-challenge__end'), act.calls.at(-1)]).toEqual([null, 'notes']);
  });

  it('ends with Put away when none went to the notes, and says only what was sorted', async () => {
    const act = actions();
    const one = [found('F1')];
    const panel = mount(viewOf(act, [run([reader('done')], one)]));
    pressed('Not a problem').click();
    panel.update(viewOf(act, [run([reader('done')], one.map((finding) => ({ ...finding, sorted: { how: 'dropped', note: null, at: 't' } })))]));
    act.finish();
    await settle();
    expect([text('.plan-challenge__end'), document.querySelector('.plan-challenge__to-notes')]).toEqual(['Challenge: all sorted1 not a problemPut away', null]);
    pressed('Put away').click();
    expect([act.calls, focus()]).toEqual([['sort F1 dropped'], 'go']);
  });

  it('says a refused sort in the page\'s words on the card, and keeps the focus on it', async () => {
    const act = actions();
    mount(viewOf(act, [run([reader('done')], three)]));
    pressed('Send to Margo').click();
    act.refuse(new PlanClientError('finding_part_gone', 'version 3 of the Blueprint no longer has requirement R4: say it in the conversation, or call it not a problem'));
    await settle();
    expect([text('.plan-challenge__card .plan-challenge__status'), focus(), pressed('Send to Margo').getAttribute('aria-disabled')]).toEqual([
      'Version 3 of the Blueprint no longer has requirement R4: say it in the conversation, or call it not a problem', 'F1', null,
    ]);
  });

  it('stamps a sorted card with where it went, then flies it off by a class, and draws the next', async () => {
    reduceMotion(false);
    const act = actions();
    const readers = [reader('done'), reader('done', 'newcomer')];
    const panel = mount(viewOf(act, [run(readers, three)]));
    pressed('Send to Margo').click();
    panel.update(viewOf(act, [run(readers, sorted(['F1']))]));
    act.finish();
    await settle();
    const card = document.querySelector<HTMLElement>('.plan-challenge__card')!;
    expect([text('.plan-challenge__stamp'), card.dataset['finding'], card.hasAttribute('inert')]).toEqual(['With your notes, not sent yet', 'F1', true]);
    await vi.advanceTimersByTimeAsync(CHALLENGE_STAMP_MS);
    expect(card.classList.contains('plan-deck__card--fly-right')).toBe(true);
    await vi.advanceTimersByTimeAsync(CHALLENGE_FLY_MS);
    expect(document.querySelector<HTMLElement>('.plan-challenge__card')?.dataset['finding']).toBe('F2');
  });

  it('shows no finding on an archived plan', () => {
    mount(viewOf(actions(), [run([reader('done')], three)], { plan: record('archived') }));
    expect(document.querySelector('.plan-challenge__card')).toBeNull();
  });
});

describe('plan challenge: what a run left', () => {
  it('says what readers that did not finish ran into, or that nothing was found, and Put away puts the focus on Challenge it', () => {
    const act = actions();
    const panel = mount(viewOf(act, [run([reader('limit', 'skeptic', 'the limit resets in about two hours'), reader('done', 'newcomer')])]));
    expect([...document.querySelectorAll('.plan-challenge__said--trouble p')].map((line) => line.textContent)).toEqual([
      'The skeptic stopped at a usage limit (the limit resets in about two hours). Challenge it again once the limit resets.',
      'Someone new found nothing that could sink it.',
    ]);
    pressed('Put away').click();
    expect([document.querySelector('.plan-challenge__said'), focus()]).toEqual([null, 'go']);
    panel.update(viewOf(act, [{ ...run([reader('done')]), id: 'H2' }]));
    // Nothing found: said plainly, with no praise the reading did not earn.
    expect([text('.plan-challenge__said p'), document.querySelector('.plan-challenge__said--trouble')]).toEqual(['The skeptic found nothing that could sink it.', null]);
  });

  it('says how many runs this version cannot read', () => {
    mount(viewOf(actions(), [], { unreadableHelpers: 1 }));
    expect(text('.plan-challenge__unreadable')).toBe('One Challenge can\'t be read by this version of Gru Command.');
  });
});
