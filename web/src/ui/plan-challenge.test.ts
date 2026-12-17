// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseBlueprintDocument } from '../../../src/plans/blueprint-doc.js';
import type { PlanFinding, PlanHelperReader, PlanHelperRun } from '../../../src/plans/challenge.js';
import { PlanClientError, type PlanBlueprintJson, type PlanRecordJson, type PlanViewQuestionJson } from '../lib/plan-client.js';
import {
  CHALLENGE_ELSEWHERE_MS,
  CHALLENGE_FLY_MS,
  CHALLENGE_SEEN_MS,
  CHALLENGE_STAMP_MS,
  ChallengePanel,
  type ChallengeActions,
  type ChallengeView,
} from './plan-challenge.js';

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
  reader: name, state, waits: null, detail, endedAt: state === 'waiting' || state === 'reading' ? null : 't',
});
const found = (id: string, more: Partial<PlanFinding> = {}): PlanFinding => ({
  id, reader: 'skeptic', weight: 'look', says: `Finding ${id}.`, sorted: null, on: { part: 'section', key: 'who', quote: null, occurrence: null }, ...more,
});
const run = (readers: readonly PlanHelperReader[], findings: readonly PlanFinding[] = []): PlanHelperRun => ({
  id: 'H1', kind: 'challenge', revision: 2, startedAt: 't', readers, findings, running: readers.some((one) => one.endedAt === null),
});
const sortedAs = (finding: PlanFinding, how: 'note' | 'dropped'): PlanFinding => ({ ...finding, sorted: { how, note: how === 'note' ? 'N1' : null, at: 't' } });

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
  return { plan: record(), blueprint, questions: [] as readonly PlanViewQuestionJson[], helpers, unreadableHelpers: 0, notes: [], actions: act, ...more };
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
const voice = (): string => text('#plan-challenge-voice');
const onLine = (selector: string): boolean => document.activeElement?.matches(selector) === true;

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
    expect(panel.head.querySelectorAll('button')).toHaveLength(0);
    panel.update(viewOf(act, [], { blueprint: null }));
    expect(panel.head.querySelectorAll('button')).toHaveLength(0);
    panel.update(viewOf(act, [], { blueprint: { planId: 'plan-0123456789ab', revision: 1, createdAt: 't', format: 1, body: '# Old' } }));
    expect(panel.head.querySelectorAll('button')).toHaveLength(0);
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
    expect([text('#plan-challenge-working'), focus(), document.querySelector('.plan-challenge__ask'), voice()]).toEqual([
      'The skeptic is starting', 'stop', null, 'Challenge started. The skeptic is starting.',
    ]);
  });

  it('closes the ask with Escape, as Not now does', () => {
    mount(viewOf(actions()));
    pressed('Challenge it').click();
    document.querySelector<HTMLElement>('.plan-challenge__start')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect([document.querySelector('.plan-challenge__ask'), focus()]).toEqual([null, 'go']);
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
    act.refuse(new PlanClientError('helper_busy', 'Challenge H1 is still reading version 2: stop it, or wait for its findings'));
    await settle();
    expect(text('.plan-challenge__status')).toBe('A Challenge is still reading: wait for what it finds, or stop it.');
  });
});

describe('plan challenge: readers at work', () => {
  it('says how many read; Stop holds while it runs and, as GC ends the readers after it answers, until they have ended; then the focus goes to the line that says how it ended, and the voice says it once', async () => {
    const act = actions();
    const panel = mount(viewOf(act, [run([reader('reading'), reader('waiting', 'newcomer')])]));
    expect([text('#plan-challenge-working'), voice()]).toEqual(['The skeptic is reading', '']);
    pressed('Stop').focus();
    pressed('Stop').click();
    pressed('Stop').click();
    expect([act.calls, focus(), pressed('Stop').getAttribute('aria-disabled')]).toEqual([['stop H1'], 'stop', 'true']);
    // GC answers with its readers still running.
    act.finish();
    await settle();
    expect([text('.plan-challenge__stop'), pressed('Stopping…').getAttribute('aria-disabled'), focus(), voice()]).toEqual(['Stopping…', 'true', 'stop', 'Stopping the Challenge.']);
    pressed('Stopping…').click();
    expect(act.calls).toEqual(['stop H1']);
    panel.update(viewOf(act, [run([reader('stopped'), reader('stopped', 'newcomer')])]));
    expect([document.querySelector('#plan-challenge-working'), onLine('.plan-challenge__said'), text('.plan-challenge__said p'), voice()]).toEqual([
      null, true, 'The skeptic and someone new stopped when you pressed Stop.', 'The skeptic stopped when you pressed Stop. Someone new stopped when you pressed Stop.',
    ]);
    // A read of the plan says nothing again.
    panel.update(viewOf(act, [run([reader('stopped'), reader('stopped', 'newcomer')])]));
    expect([onLine('.plan-challenge__said'), voice()]).toEqual([true, 'The skeptic stopped when you pressed Stop. Someone new stopped when you pressed Stop.']);
  });

  it('puts the focus on the first card when Stop goes because the readers ended, and the voice says what each brought, once; nothing for readers that ended before the plan was shown', () => {
    const act = actions();
    // A run that ended before the plan was shown is history: nothing is said of it.
    const earlier = run([reader('done')], [sortedAs(found('F1'), 'dropped')]);
    const panel = mount(viewOf(act, [earlier, { ...run([reader('reading'), reader('reading', 'newcomer')]), id: 'H2' }]));
    expect(voice()).toBe('');
    pressed('Stop').focus();
    const ended = { ...run([reader('done'), reader('done', 'newcomer')], [found('F2'), found('F3'), found('F4')]), id: 'H2' };
    panel.update(viewOf(act, [earlier, ended]));
    expect([focus(), voice()]).toEqual(['F2', 'The skeptic found 3 things to sort. Someone new found nothing that could sink it.']);
  });

  it('says a restart of GC ended the readers, with Challenge it again, and the focus goes to that line', () => {
    const act = actions();
    const panel = mount(viewOf(act, [run([reader('reading')])]));
    pressed('Stop').focus();
    panel.update(viewOf(act, [run([reader('stopped', 'skeptic', 'GC restarted while they were reading')])]));
    const said = 'The skeptic stopped: GC restarted while they were reading. Challenge it again when you are ready.';
    expect([text('.plan-challenge__said p'), onLine('.plan-challenge__said'), voice(), document.querySelector('#plan-challenge-go') !== null]).toEqual([said, true, said, true]);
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

  it('shows how many are left, who found it, how much it weighs, what they found, its part and its words on their line, with Send to Margo and Not a problem; its name holds them all', () => {
    mount(viewOf(actions(), [run([reader('done'), reader('done', 'newcomer')], three)]));
    const card = document.querySelector<HTMLElement>('.plan-challenge__card')!;
    expect([
      text('.plan-challenge__card .lbl'),
      [...card.querySelectorAll('.plan-challenge__chips .pp-chip')].map((chip) => [chip.textContent, chip.classList.contains('pp-chip--alert')]),
      text('.plan-challenge__says'), text('.plan-challenge__part'), text('.plan-challenge__line'), text('.plan-challenge__mark'),
      [...card.querySelectorAll('button')].map((one) => one.textContent),
      card.getAttribute('aria-label'),
    ]).toEqual([
      'Challenge · 3 to sort', [['The skeptic', false], ['could sink it', true]],
      'Newest wins, but newest by when a tick was made or when it arrives?', 'Requirement R4', 'Ticking off works with no signal and catches up later.', 'catches up later',
      ['Send to Margo', 'Not a problem'],
      '3 to sort. The skeptic, could sink it: Newest wins, but newest by when a tick was made or when it arrives?',
    ]);
  });

  it('sets a long finding smaller, so 600 characters are no wall of bold', () => {
    mount(viewOf(actions(), [run([reader('done')], [found('F1', { says: `${'A long finding. '.repeat(15)}End.` })])]));
    expect(document.querySelector('.plan-challenge__says')?.classList.contains('plan-challenge__says--long')).toBe(true);
  });

  it('offers no Send for a part the latest version no longer has, and leads to the tray when it or the plan is full', () => {
    const act = actions();
    const gone = found('F1', { on: { part: 'requirement', key: 'R9', quote: null, occurrence: null } });
    const panel = mount(viewOf(act, [run([reader('done')], [gone])]));
    const card = document.querySelector<HTMLElement>('.plan-challenge__card')!;
    card.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true }));
    expect([[...card.querySelectorAll('button')].map((one) => one.textContent), text('.plan-challenge__keys'), act.calls]).toEqual([['Not a problem'], 'Key: 2 drops', []]);
    const tray = Array.from({ length: 20 }, () => ({ status: 'draft' }));
    panel.update(viewOf(act, [run([reader('done')], three)], { notes: tray }));
    expect([[...document.querySelectorAll('.plan-challenge__card button')].map((one) => one.textContent), text('.plan-challenge__room')]).toEqual([
      ['Go to your notes', 'Not a problem'], 'Your notes hold 20, as many as they can: send them to Margo first.',
    ]);
    pressed('Go to your notes').click();
    expect(act.calls).toEqual(['notes']);
  });

  it('keeps the focus where it was when the plan is read again, and the card drawn again does not come in again', () => {
    const act = actions();
    const panel = mount(viewOf(act, [run([reader('done')], three)]));
    expect(document.querySelector('.plan-challenge__card')?.classList.contains('plan-challenge--again')).toBe(false);
    pressed('Not a problem').focus();
    panel.update(viewOf(act, [run([reader('done')], three)], { blueprint: { ...blueprint, revision: 3 } }));
    expect([focus(), document.querySelector('.plan-challenge__card')?.classList.contains('plan-challenge--again')]).toEqual(['drop', true]);
  });

  it('keeps one pile as readers end one after the other: a reader\'s findings join its end, "Sorted so far" while one still reads, its trouble under the card, "all sorted" only after the last, counted from GC\'s record', async () => {
    const act = actions();
    const at = (newcomer: PlanHelperReader['state'], audience: PlanHelperReader['state'], findings: readonly PlanFinding[]): PlanHelperRun =>
      run([reader('done'), reader(newcomer, 'newcomer'), reader(audience, 'audience', audience === 'failed' ? 'Error: socket hang up' : null)], findings);
    const skeptics = [found('F1'), found('F2', { weight: 'sink' })];
    const panel = mount(viewOf(act, [at('reading', 'reading', skeptics)]));
    const shown = (): string | undefined => document.querySelector<HTMLElement>('.plan-challenge__card')?.dataset['finding'];
    expect([text('.plan-challenge__card .lbl'), shown()]).toEqual(['Challenge · 2 to sort', 'F1']);
    // The person it is for fails while F1 is open: said under the card, with what to do.
    panel.update(viewOf(act, [at('reading', 'failed', skeptics)]));
    const trouble = document.querySelector('.plan-challenge__said--trouble')!;
    expect([document.querySelector('.plan-challenge__card')!.compareDocumentPosition(trouble) & Node.DOCUMENT_POSITION_FOLLOWING, text('.plan-challenge__said--trouble p'), shown()]).toEqual([
      Node.DOCUMENT_POSITION_FOLLOWING, 'The person it is for could not finish. Challenge it again; if it fails again, GC\'s log says why.', 'F1',
    ]);
    // The owner sorts both: Someone new is still reading, so nothing says all sorted and nothing is put away.
    pressed('Send to Margo').click();
    const one = [sortedAs(skeptics[0]!, 'note'), skeptics[1]!];
    panel.update(viewOf(act, [at('reading', 'failed', one)]));
    act.finish();
    await settle();
    pressed('Not a problem').click();
    const both = [one[0]!, sortedAs(skeptics[1]!, 'dropped')];
    panel.update(viewOf(act, [at('reading', 'failed', both)]));
    act.finish();
    await settle();
    expect([text('.plan-challenge__sofar'), document.querySelector('.plan-challenge__end'), [...document.querySelectorAll('#plan-challenge button')].length]).toEqual([
      'Sorted so far. Someone new is still reading.', null, 0,
    ]);
    // Someone new ends with a finding: it joins the end of the pile, its card comes by itself and holds its buttons a moment.
    const all = [...both, found('F3', { reader: 'newcomer' })];
    panel.update(viewOf(act, [at('done', 'failed', all)]));
    pressed('Not a problem').click();
    expect([text('.plan-challenge__card .lbl'), shown(), pressed('Not a problem').getAttribute('aria-disabled'), act.calls.length, voice()]).toEqual([
      'Challenge · 1 to sort', 'F3', 'true', 2, 'Someone new found 1 thing to sort.',
    ]);
    await vi.advanceTimersByTimeAsync(CHALLENGE_SEEN_MS);
    pressed('Not a problem').click();
    panel.update(viewOf(act, [at('done', 'failed', all.map((finding) => (finding.id === 'F3' ? sortedAs(finding, 'dropped') : finding)))]));
    act.finish();
    await settle();
    // All sorted, once the last reader has ended: counted from GC's record.
    expect([act.calls, text('.plan-challenge__end b'), text('.plan-challenge__end span')]).toEqual([
      ['sort F1 note', 'sort F2 dropped', 'sort F3 dropped'], 'Challenge: all sorted', '1 with your notes, not sent yet · 2 not a problem',
    ]);
  });

  it('counts the end from GC\'s record, with what was sorted before the page was opened', async () => {
    const act = actions();
    const earlier = [sortedAs(found('F1'), 'note'), sortedAs(found('F2'), 'note'), found('F3')];
    const panel = mount(viewOf(act, [run([reader('done')], earlier)]));
    pressed('Not a problem').click();
    panel.update(viewOf(act, [run([reader('done')], earlier.map((finding) => (finding.id === 'F3' ? sortedAs(finding, 'dropped') : finding)))]));
    act.finish();
    await settle();
    expect(text('.plan-challenge__end span')).toBe('2 with your notes, not sent yet · 1 not a problem');
  });

  it('says a card sorted in another window for a moment, then the next one comes, and a press meant for the first never counts for it', async () => {
    const act = actions();
    const readers = [reader('done'), reader('done', 'newcomer')];
    const panel = mount(viewOf(act, [run(readers, three)]));
    document.querySelector<HTMLElement>('.plan-challenge__card')!.focus();
    panel.update(viewOf(act, [run(readers, three.map((finding) => (finding.id === 'F1' ? sortedAs(finding, 'dropped') : finding)))]));
    pressed('Not a problem').click();
    expect([document.querySelector<HTMLElement>('.plan-challenge__card')?.dataset['finding'], text('.plan-challenge__stamp'), act.calls, voice()]).toEqual([
      'F1', 'Not a problemsorted in another window', [], 'This one was sorted in another window. The next one comes in a moment.',
    ]);
    await vi.advanceTimersByTimeAsync(CHALLENGE_ELSEWHERE_MS);
    pressed('Not a problem').click();
    expect([document.querySelector<HTMLElement>('.plan-challenge__card')?.dataset['finding'], focus(), act.calls]).toEqual(['F2', 'F2', []]);
    await vi.advanceTimersByTimeAsync(CHALLENGE_SEEN_MS);
    pressed('Not a problem').click();
    expect(act.calls).toEqual(['sort F2 dropped']);
  });

  it('leaves another plan alone when a sort on this one comes back after it was opened', async () => {
    const act = actions();
    const panel = mount(viewOf(act, [run([reader('done')], [found('F1')])]));
    pressed('Send to Margo').click();
    panel.update(viewOf(act, [], { plan: { ...record(), id: 'plan-ba0e00000000', name: 'Bakery' }, blueprint: null }));
    act.finish();
    await settle();
    expect([document.querySelector('.plan-challenge__end'), document.querySelector('#plan-challenge')?.hasAttribute('hidden')]).toEqual([null, true]);
  });

  it('draws no end on another plan whose run has the same name when a sort on this one comes back there', async () => {
    const act = actions();
    const panel = mount(viewOf(act, [run([reader('done')], [found('F1')])]));
    pressed('Send to Margo').click();
    // Bakery's own first run is H1 too, sorted in another window: nobody sorted it here.
    const bakery = { ...record(), id: 'plan-ba0e00000000', name: 'Bakery' };
    panel.update(viewOf(act, [run([reader('done')], [sortedAs(found('F1'), 'dropped')])], { plan: bakery, blueprint: { ...blueprint, planId: bakery.id } }));
    act.finish();
    await vi.runAllTimersAsync();
    expect([document.querySelector('.plan-challenge__end'), document.querySelector('.plan-challenge__stamp')]).toEqual([null, null]);
  });

  it('keeps the end to the run it was sorted in: a new Challenge sorted in another window draws no end here', async () => {
    const act = actions();
    const panel = mount(viewOf(act, [run([reader('done')], [found('F1')])]));
    pressed('Not a problem').click();
    const first = run([reader('done')], [sortedAs(found('F1'), 'dropped')]);
    panel.update(viewOf(act, [first]));
    act.finish();
    await vi.runAllTimersAsync();
    expect(document.querySelector('.plan-challenge__end b')?.textContent).toBe('Challenge: all sorted');
    // H2 was started, read and sorted in another window.
    panel.update(viewOf(act, [first, { ...run([reader('done')], [sortedAs(found('F2'), 'note')]), id: 'H2' }]));
    expect(document.querySelector('.plan-challenge__end')).toBe(null);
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
    expect([text('.plan-challenge__card .lbl'), focus()]).toEqual(['Challenge · 2 to sort', 'F2']);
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
      'The latest version no longer has that part: say it in the conversation, or call it not a problem.', 'F1', null,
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

describe('plan challenge: nothing moves under the owner\'s hand (the second look\'s H1)', () => {
  const slot = (): HTMLElement | null => document.querySelector<HTMLElement>('#plan-challenge > .plan-challenge__pile');
  const held = (label: string): string | null => pressed(label).getAttribute('aria-disabled');

  it('turns the ask into the reading card in the pile\'s place on Start: who reads, what each looks for and where each is, with Stop on it, the head saying who is at work', async () => {
    const act = actions();
    const panel = mount(viewOf(act));
    pressed('Challenge it').click();
    pressed('Start').click();
    const two = (skeptic: PlanHelperReader, newcomer: PlanHelperReader): PlanHelperRun => run([skeptic, newcomer]);
    panel.update(viewOf(act, [two(reader('waiting'), { ...reader('waiting', 'newcomer'), waits: 'place' })]));
    act.finish();
    await settle();
    expect([
      slot()?.firstElementChild?.classList.contains('plan-challenge__reading'), [...document.querySelectorAll('.plan-challenge__reading li')].map((item) => item.textContent),
      focus(), slot()?.contains(document.activeElement), panel.head.querySelector('.plan-challenge__stop'), text('#plan-challenge-working'), voice(), slot()?.dataset['anchor'],
    ]).toEqual([
      true,
      ['The skeptic looks for what could go wrong in version 2. Starting', 'Someone new looks for what only the people who planned it would know. Waits for a free place'],
      'stop', true, null, 'The skeptic is starting, someone new waits for a free place', 'Challenge started. The skeptic is starting, someone new waits for a free place.', 'challenge-pile',
    ]);
    // Read again as readers move on: the card is drawn again, not brought in again.
    panel.update(viewOf(act, [two(reader('reading'), { ...reader('waiting', 'newcomer'), waits: 'reviews' })]));
    expect([[...document.querySelectorAll('.plan-challenge__state')].map((state) => state.textContent), document.querySelector('.plan-challenge__reading.plan-challenge--again') !== null, focus()]).toEqual([
      ['Reading', 'Waits for their turn behind Perkins\'s reviews'], true, 'stop',
    ]);
    // The first finding takes the pile's place; Stop goes to the head, with the focus.
    panel.update(viewOf(act, [run([reader('done'), reader('reading', 'newcomer')], [found('F1')])]));
    expect([slot()?.querySelector('.plan-challenge__card') !== null, document.querySelector('.plan-challenge__reading'), focus(), panel.head.contains(document.activeElement)]).toEqual([true, null, 'stop', true]);
  });

  it('holds the buttons of any card that comes without the owner\'s own press here, the first one too, and of none the owner\'s own sort brought, nor of the one the page opened with', async () => {
    const act = actions();
    const reading = run([reader('reading'), reader('reading', 'newcomer')]);
    const panel = mount(viewOf(act, [reading]));
    // The first finding: held for a moment, then pressable.
    panel.update(viewOf(act, [run([reader('done'), reader('reading', 'newcomer')], [found('F1'), found('F2')])]));
    expect([held('Send to Margo'), held('Not a problem')]).toEqual(['true', 'true']);
    pressed('Send to Margo').click();
    expect(act.calls).toEqual([]);
    const card = document.querySelector('.plan-challenge__card');
    await vi.advanceTimersByTimeAsync(CHALLENGE_SEEN_MS);
    // Let go on the card as it is: nothing is drawn anew under the owner's hand.
    expect([held('Send to Margo'), held('Not a problem'), document.querySelector('.plan-challenge__card') === card]).toEqual([null, null, true]);
    // The owner's own sort brings F2: pressable at once.
    pressed('Not a problem').click();
    panel.update(viewOf(act, [run([reader('done'), reader('reading', 'newcomer')], [sortedAs(found('F1'), 'dropped'), found('F2')])]));
    act.finish();
    await settle();
    expect([document.querySelector<HTMLElement>('.plan-challenge__card')?.dataset['finding'], held('Not a problem')]).toEqual(['F2', null]);
    // A page opened on a card: it came with the page, and is not held.
    document.body.replaceChildren();
    mount(viewOf(actions(), [run([reader('done')], [found('F7')])]));
    expect(held('Send to Margo')).toBeNull();
  });

  it('gives the pile\'s place to a run that found nothing and to the end, and puts trouble under the card or line that holds it', async () => {
    const act = actions();
    const panel = mount(viewOf(act, [run([reader('reading')])]));
    panel.update(viewOf(act, [run([reader('done')])]));
    expect([slot()?.firstElementChild?.className, text('.plan-challenge__pile p')]).toEqual(['plan-challenge__said', 'The skeptic found nothing that could sink it.']);
    // With a card in the pile, a reader's trouble sits under it, outside it.
    panel.update(viewOf(act, [run([reader('done'), reader('failed', 'newcomer', 'x')], [found('F1')])]));
    expect([slot()?.querySelector('.plan-challenge__said'), slot()?.nextElementSibling?.classList.contains('plan-challenge__said--trouble')]).toEqual([null, true]);
    // The end takes the pile's place too.
    const ending = actions();
    document.body.replaceChildren();
    const ended = mount(viewOf(ending, [run([reader('done')], [found('F1')])]));
    pressed('Not a problem').click();
    ended.update(viewOf(ending, [run([reader('done')], [sortedAs(found('F1'), 'dropped')])]));
    ending.finish();
    await settle();
    expect([slot()?.firstElementChild?.classList.contains('plan-challenge__end'), slot()?.dataset['anchor']]).toEqual([true, 'challenge-pile']);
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
