// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseBlueprintDocument } from '../../../src/plans/blueprint-doc.js';
import type { PlanResearchRun, ResearchResult } from '../../../src/plans/research.js';
import type { PlanFilmRun } from '../../../src/plans/film.js';
import { PlanClientError, type PlanBlueprintJson, type PlanRecordJson, type PlanViewQuestionJson } from '../lib/plan-client.js';
import {
  RESEARCH_ELSEWHERE_MS,
  RESEARCH_SEEN_MS,
  ResearchPanel,
  type ResearchActions,
  type ResearchView,
} from './plan-research.js';
import { cardResearchQuestion } from '../lib/plan-research.js';

/**
 * Research on the page (#693 phase 4): the ask shows the exact words that go
 * out ("This question goes out to the web"), hints at names and addresses
 * without blocking, and says what the runtime can do (Claude Code searches;
 * Pi reads pages it or the owner can name). The result is one card at a
 * time in Challenge's look and keys: short answer, facts with sources (a
 * new tab, no referrer), options for a card, Send to Margo or Drop.
 */

const document2 = parseBlueprintDocument({
  sections: { what: 'A shared list.', who: 'Priya and Sam share a kitchen.', done: 'No doubles.', scope: 'The list.' },
  requirements: [{ id: 'R1', text: 'Both phones show the same list.' }],
  assumptions: [{ key: 'one-store', says: 'You shop at one store.' }],
  ideas: [],
  flow: { lanes: [{ id: 'priya', name: 'Priya' }, { id: 'app', name: 'Pantry Pal', app: true }], steps: [
    { id: 'start', lane: 'priya', kind: 'start', title: 'Open', next: 'end' },
    { id: 'end', lane: 'priya', kind: 'end', title: 'Done' },
  ] },
}, { previous: null, cards: [] });

const record = (status: PlanRecordJson['status'] = 'planning'): PlanRecordJson => ({
  id: 'plan-0123456789ab', name: 'Pantry Pal', repo: null, status, blueprintRevision: 2, createdAt: 't', updatedAt: 't',
});
const blueprint: PlanBlueprintJson = { planId: 'plan-0123456789ab', revision: 2, createdAt: 't', format: 2, document: document2 };
const result = (more: Partial<ResearchResult> = {}): ResearchResult => ({
  found: 'enough',
  answer: 'A shared list for two phones is usually free.',
  facts: [
    { says: 'A shared list is free for a household.', quote: 'free for a household of two', source: { url: 'https://www.pantryapps.example/pricing', site: 'pantryapps.example', title: 'Shared list pricing' } },
    { says: 'Most apps sync within seconds.', quote: 'syncs within a few seconds', source: { url: 'https://reviews.example/best', site: 'reviews.example', title: null } },
  ],
  options: [
    { label: 'Keep one shared list, free', why: 'Matches what most apps offer a household.' },
    { label: 'Use a paid plan', why: 'A few dollars a month for faster sync.' },
  ],
  ...more,
});

const run = (more: Partial<PlanResearchRun> = {}): PlanResearchRun => ({
  id: 'Q1', revision: 2, startedAt: 't', question: 'What do shared list apps cost?',
  about: { kind: 'card', key: 'where', question: 'Where does the list live?' }, search: true,
  state: 'waiting', detail: null, endedAt: null, pages: [], queries: [], result: null, sorted: null, running: true, ...more,
});

const filmRun = (more: Partial<PlanFilmRun> = {}): PlanFilmRun => ({
  id: 'F1', run: 'Q1', url: 'https://www.pantryapps.example/pricing', site: 'pantryapps.example', kind: 'stills',
  steps: [{ action: 'open' }, { action: 'scroll', direction: 'down', pixels: 600 }, { action: 'press', name: 'Pricing' }],
  local: false, state: 'filming', detail: null, startedAt: '2026-12-17T10:00:00.000Z', endedAt: null, pictures: [], running: true, ...more,
});

function actions(): ResearchActions & { readonly calls: string[]; finish: () => void; refuse: (error: unknown) => void } {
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
    start: (question: string, about: unknown) => pending(`start ${question} ${JSON.stringify(about)}`),
    stop: (id: string) => pending(`stop ${id}`),
    sort: (id: string, how: 'note' | 'dropped') => pending(`sort ${id} ${how}`),
    film: (id: string, url: string, kind: string) => pending(`film ${id} ${url} ${kind}`),
    stopFilm: (id: string) => pending(`stopFilm ${id}`),
    showNotes: () => { calls.push('notes'); },
  };
  return out;
}

function viewOf(act: ResearchActions, research: readonly PlanResearchRun[] = [], more: Partial<ResearchView> = {}): ResearchView {
  return {
    plan: record(), blueprint, questions: [] as readonly PlanViewQuestionJson[], research, unreadableResearch: 0,
    researchSearch: true, notes: [], actions: act, ...more,
  };
}

function mount(view: ResearchView): ResearchPanel {
  const panel = new ResearchPanel();
  document.body.append(panel.head, panel.stage);
  panel.update(view);
  return panel;
}

const settle = async (): Promise<void> => { await vi.advanceTimersByTimeAsync(0); };
const pressed = (label: string): HTMLButtonElement => {
  const found = [...document.querySelectorAll<HTMLButtonElement>('button')].find((candidate) => candidate.textContent === label);
  if (found === undefined) throw new Error(`no button "${label}"`);
  return found;
};
const text = (selector: string): string => document.querySelector(selector)?.textContent ?? '';
const voice = (): string => text('#plan-research-voice');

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

describe('plan research: the ask', () => {
  it('shows the exact words, that they go to the web, hints at names and addresses without blocking, and says what Pi can do', async () => {
    const act = actions();
    const panel = mount(viewOf(act, [], { researchSearch: false }));
    panel.openAsk({ question: cardResearchQuestion('Where does the list live?'), about: { kind: 'card', key: 'where', question: 'Where does the list live?' } });
    expect(text('.plan-research__goes')).toBe('This question goes out to the web');
    const input = document.querySelector<HTMLInputElement>('.plan-research__input')!;
    expect(input.value).toBe('Where does the list live?');
    expect(text('.plan-research__fine')).toContain('Only these words go to the web');
    expect(text('.plan-research__fine')).toContain('reads pages you or it can name');
    expect(text('.plan-research__fine')).not.toContain('It can search the web');
    input.value = 'What does Pantry Pal cost, and can Priya pay at priya@example.com?';
    input.dispatchEvent(new Event('input'));
    expect(text('.plan-research__hints')).toContain('Pantry Pal');
    expect(text('.plan-research__hints')).toContain('Priya');
    expect(text('.plan-research__hints')).toContain('priya@example.com');
    // A hint is never a block: Start is offered and sends exactly these words.
    const start = pressed('Start');
    expect(start.getAttribute('aria-disabled')).toBeNull();
    start.click();
    await settle();
    expect(act.calls).toEqual([`start What does Pantry Pal cost, and can Priya pay at priya@example.com? ${JSON.stringify({ kind: 'card', key: 'where', question: 'Where does the list live?' })}`]);
  });

  it('says on Claude Code that it searches, and on Not now or Escape returns the focus without sending anything', () => {
    const act = actions();
    const panel = mount(viewOf(act, [], { researchSearch: true }));
    const back = vi.fn();
    panel.openAsk({ question: 'What do shared list apps cost?', about: { kind: 'card', key: 'where', question: 'Where does the list live?' }, returnFocus: back });
    expect(text('.plan-research__fine')).toContain('It can search the web and read pages.');
    const input = document.querySelector<HTMLInputElement>('.plan-research__input')!;
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(document.querySelector('.plan-research__ask')).toBeNull();
    expect(back).toHaveBeenCalledTimes(1);
    expect(act.calls).toEqual([]);
    panel.openAsk({ question: 'What do shared list apps cost?', about: { kind: 'card', key: 'where', question: 'Where does the list live?' } });
    pressed('Not now').click();
    expect(document.querySelector('.plan-research__ask')).toBeNull();
  });

  it('keeps the ask open with the refusal in the page\'s words when a start is refused', async () => {
    const act = actions();
    const panel = mount(viewOf(act));
    panel.openAsk({ question: 'Where does the list live?', about: { kind: 'card', key: 'where', question: 'Where does the list live?' } });
    pressed('Start').click();
    await settle();
    act.refuse(new PlanClientError('research_busy', 'this plan has 2 Research runs reading already: stop one, or wait for its result', 409));
    await settle();
    expect(document.querySelector('.plan-research__ask')).not.toBeNull();
    expect(text('.plan-research__status')).toBe('Two Research runs are reading already: stop one, or wait for its result.');
    expect(document.activeElement?.getAttribute('data-focus')).toBe('question');
  });

  it('holds Start while the question is empty or too long, and follows the truth of a new kind of question', async () => {
    const act = actions();
    const panel = mount(viewOf(act));
    panel.openAsk({ question: '', about: { kind: 'part', part: 'assumption', key: 'one-store', quote: null, occurrence: null, revision: 2 } });
    const input = document.querySelector<HTMLInputElement>('.plan-research__input')!;
    expect(pressed('Start').getAttribute('aria-disabled')).toBe('true');
    expect(text('.plan-research__problem')).toBe('Say what to find out first.');
    input.value = 'This question holds Pantry Pal and priya@example.com for you.';
    input.dispatchEvent(new Event('input'));
    expect(pressed('Start').getAttribute('aria-disabled')).toBeNull();
    expect(text('.plan-research__hints')).toContain('Pantry Pal');
    expect(text('.plan-research__hints')).toContain('priya@example.com');
    pressed('Start').click();
    await settle();
    expect(act.calls[0]).toContain('"kind":"part"');
    expect(act.calls[0]).toContain('"revision":2');
  });
});

describe('plan research: a run at work and its trouble', () => {
  it('says how many pages it read, with Stop held until it has ended, and what a restart or a limit stopped it for', async () => {
    const act = actions();
    const panel = mount(viewOf(act, [run()]));
    expect(text('.plan-research__chip')).toBe('Research waits for its turn behind Perkins\'s reviews');
    panel.update(viewOf(act, [run({ state: 'reading', pages: [{ url: 'u', site: 's', title: null }, { url: 'u2', site: 's', title: null }] })]));
    expect(text('.plan-research__chip')).toBe('Researching… 2 pages read');
    const stop = pressed('Stop');
    stop.click();
    await settle();
    expect(act.calls).toEqual(['stop Q1']);
    act.finish();
    await settle();
    expect(text('.plan-research__stop')).toBe('Stopping…');
    expect(pressed('Stopping…').getAttribute('aria-disabled')).toBe('true');
    panel.update(viewOf(act, [run({ state: 'stopped', detail: null, running: false, endedAt: 't' })]));
    expect(document.querySelector('.plan-research__stop')).toBeNull();
    expect(text('.plan-research__trouble')).toContain('Research stopped when you pressed Stop.');
    expect(voice()).toBe('Research stopped when you pressed Stop.');
    pressed('Put away').click();
    expect(document.querySelector('.plan-research__trouble')).toBeNull();
  });

  it('says a usage limit with when it resets, a failure with what to do, and shows what it searched after it ended', () => {
    const act = actions();
    const panel = mount(viewOf(act, [run()]));
    panel.update(viewOf(act, [run({ state: 'limit', detail: 'resets 4pm (UTC)', running: false, endedAt: 't', queries: ['shared list pricing'] })]));
    expect(text('.plan-research__trouble')).toContain('Research stopped at a usage limit (resets 4pm (UTC)). Research it again once the limit resets.');
    expect(text('.plan-research__queries')).toBe('Searched the web for: “shared list pricing”.');
    pressed('Put away').click();
    panel.update(viewOf(act, [run({ id: 'Q2', state: 'failed', detail: 'Error: socket hang up', running: false, endedAt: 't' })]));
    expect(text('.plan-research__trouble')).toContain('Research could not finish. Research it again; if it fails again, GC\'s log says why.');
  });

  it('says nothing was found plainly, and after a restart why it stopped', () => {
    const act = actions();
    const panel = mount(viewOf(act, [run({ state: 'reading', pages: [{ url: 'u', site: 's', title: null }] })]));
    panel.update(viewOf(act, [run({
      state: 'done', running: false, endedAt: 't', pages: [{ url: 'https://site.test/', site: 'site.test', title: 'Page' }],
      result: result({ found: 'nothing', answer: 'Nothing on the web answered this question plainly.', facts: [], options: [] }),
    })]));
    expect(text('.plan-research__found')).toBe('Nothing found');
    expect(text('.plan-research__answer')).toBe('Nothing on the web answered this question plainly.');
    expect(document.querySelectorAll('.plan-research__fact')).toHaveLength(0);
    expect(voice()).toBe('Research found nothing.');
    panel.update(viewOf(act, [run({ id: 'Q2', state: 'stopped', detail: 'GC restarted while it was reading', running: false, endedAt: 't' })]));
    expect(text('.plan-research__trouble')).toContain('Research stopped: GC restarted while it was reading. Research it again when you are ready.');
  });
});

describe('plan research: a result easy to judge', () => {
  it('shows the answer first, the facts with sources in a new tab without referrer, the options for a card, what it searched, and Send or Drop by key', async () => {
    const act = actions();
    const panel = mount(viewOf(act, [run({ state: 'reading', pages: [{ url: 'https://www.pantryapps.example/pricing', site: 'pantryapps.example', title: 'Shared list pricing' }] })]));
    panel.update(viewOf(act, [run({
      state: 'done', running: false, endedAt: 't', pages: [{ url: 'https://www.pantryapps.example/pricing', site: 'pantryapps.example', title: 'Shared list pricing' }],
      result: result(), queries: ['shared list pricing'],
    })]));
    expect(voice()).toBe('Research finished: 2 facts from 1 page.');
    const card = document.querySelector<HTMLElement>('.plan-research__result')!;
    expect(card.getAttribute('aria-label')).toContain('Enough to go on');
    expect(card.getAttribute('aria-label')).toContain('A shared list for two phones is usually free.');
    expect(text('.plan-research__answer')).toBe('A shared list for two phones is usually free.');
    const facts = [...document.querySelectorAll<HTMLElement>('.plan-research__fact')];
    expect(facts).toHaveLength(2);
    expect(facts[0]!.textContent).toContain('A shared list is free for a household.');
    expect(facts[0]!.querySelector('.plan-research__quote')?.textContent).toBe('free for a household of two');
    const links = [...document.querySelectorAll<HTMLAnchorElement>('.plan-research__source')];
    expect(links.map((link) => [link.href, link.target, link.rel, link.textContent])).toEqual([
      ['https://www.pantryapps.example/pricing', '_blank', 'noopener noreferrer', 'pantryapps.example · Shared list pricing'],
      ['https://reviews.example/best', '_blank', 'noopener noreferrer', 'reviews.example'],
    ]);
    expect(text('.plan-research__options-head')).toBe('What it would mean for this plan\'s question');
    expect(text('.plan-research__options')).toContain('Keep one shared list, free');
    expect(text('.plan-research__options')).toContain('Matches what most apps offer a household.');
    expect(text('.plan-research__queries')).toBe('Searched the web for: “shared list pricing”.');
    expect([pressed('Send to Margo').getAttribute('aria-keyshortcuts'), pressed('Drop').getAttribute('aria-keyshortcuts')]).toEqual(['1', '2']);
    // Answer is first: it comes before the facts in the DOM.
    const answer = card.querySelector('.plan-research__answer')!;
    const factsList = card.querySelector('.plan-research__facts')!;
    expect(answer.compareDocumentPosition(factsList) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    card.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true }));
    await settle();
    expect(act.calls).toEqual(['sort Q1 note']);
    panel.update(viewOf(act, [run({ state: 'done', running: false, endedAt: 't', result: result(), sorted: { how: 'note', note: 'N1', at: 't' } })]));
    act.finish();
    await settle();
    expect(document.querySelector('.plan-research__result')).toBeNull();
    expect(text('.plan-research__end')).toContain('1 with your notes, not sent yet');
  });

  it('replaces Send with Go to your notes when the tray is full, and Drop sends dropped by key 2', async () => {
    const act = actions();
    const full = Array.from({ length: 20 }, () => ({ status: 'draft' }));
    const panel = mount(viewOf(act, [run({ state: 'done', running: false, endedAt: 't', result: result() })], { notes: full }));
    expect(document.querySelector('.plan-research__send')).toBeNull();
    expect(text('.plan-research__room')).toContain('Your notes hold 20, as many as they can');
    pressed('Go to your notes').click();
    expect(act.calls).toEqual(['notes']);
    panel.update(viewOf(act, [run({ id: 'Q2', state: 'done', running: false, endedAt: 't', result: result({ found: 'little', answer: 'Too little to go on.' }) })]));
    const card = document.querySelector<HTMLElement>('.plan-research__result')!;
    expect(text('.plan-research__found')).toBe('Too little to go on');
    card.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true }));
    await settle();
    expect(act.calls.at(-1)).toBe('sort Q2 dropped');
    act.finish();
    await settle();
  });

  it('shows a result sorted in another window, holds the next one a moment, and puts the end with the count from GC\'s record', async () => {
    const act = actions();
    const first = run({ state: 'done', running: false, endedAt: 't', result: result() });
    const panel = mount(viewOf(act, [first]));
    expect(document.querySelector('.plan-research__result')).not.toBeNull();
    const second = run({ id: 'Q2', state: 'done', running: false, endedAt: 't', result: result({ answer: 'Another answer.' }) });
    panel.update(viewOf(act, [{ ...first, sorted: { how: 'dropped', note: null, at: 't' } }, second]));
    expect(text('.plan-research__result')).toContain('sorted in another window');
    expect(voice()).toBe('This one was sorted in another window. The next one comes in a moment.');
    await vi.advanceTimersByTimeAsync(RESEARCH_ELSEWHERE_MS);
    expect(text('.plan-research__answer')).toBe('Another answer.');
    document.querySelector<HTMLElement>('.plan-research__result')!.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true }));
    await settle();
    expect(act.calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(RESEARCH_SEEN_MS);
    document.querySelector<HTMLElement>('.plan-research__result')!.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true }));
    await settle();
    expect(act.calls).toEqual(['sort Q2 dropped']);
    panel.update(viewOf(act, [
      { ...first, sorted: { how: 'dropped', note: null, at: 't' } },
      { ...second, sorted: { how: 'dropped', note: null, at: 't' } },
    ]));
    act.finish();
    await settle();
    expect(text('.plan-research__end')).toContain('Research: all sorted');
    expect(text('.plan-research__end')).toContain('2 dropped');
  });

  it('shows a finished result on an archived plan read-only, with what it found and no Send or Drop', () => {
    const act = actions();
    const panel = mount(viewOf(act, [run({ state: 'done', running: false, endedAt: 't', result: result() })], { plan: record('archived') }));
    expect(text('.plan-research__answer')).toBe('A shared list for two phones is usually free.');
    expect(document.querySelector('.plan-research__result')).not.toBeNull();
    expect(text('.plan-research__room')).toBe('This plan is archived: nothing changes now.');
    expect(document.querySelector('.plan-research__send')).toBeNull();
    expect(document.querySelector('.plan-research__drop')).toBeNull();
    expect(document.querySelectorAll('.plan-research__fact')).toHaveLength(2);
    panel.update(viewOf(act, [run({ state: 'done', running: false, endedAt: 't', result: result() })], { plan: record('archived') }));
    expect(document.querySelector('.plan-research__result')).not.toBeNull();
  });

  it('asks before filming: exact address and steps, a local notice, an editable address and format, and nothing before Start', async () => {
    const act = actions();
    const shot = result({ shotList: { url: 'https://www.pantryapps.example/pricing', steps: [{ action: 'open' }, { action: 'scroll', direction: 'down', pixels: 600 }, { action: 'press', name: 'Pricing' }] } });
    mount(viewOf(act, [run({ state: 'done', running: false, endedAt: 't', result: shot })]));
    const buttons = [...document.querySelectorAll<HTMLButtonElement>('.plan-research__filmbtn')];
    expect(buttons).toHaveLength(1);
    expect(buttons[0]!.textContent).toBe('Show me how it looks');
    buttons[0]!.click();
    expect(act.calls).toEqual([]);
    expect(text('.plan-research__filmgoes')).toBe('This opens https://www.pantryapps.example/pricing in GC\'s own browser, with no sign-in.');
    // Escape and Not now close the film confirm without starting anything.
    document.querySelector<HTMLElement>('.plan-research__filmconfirm')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(document.querySelector('.plan-research__filmconfirm')).toBeNull();
    expect(act.calls).toEqual([]);
    expect(document.activeElement?.classList.contains('plan-research__filmbtn')).toBe(true);
    document.querySelector<HTMLButtonElement>('.plan-research__filmbtn')!.click();
    pressed('Not now').click();
    expect(document.querySelector('.plan-research__filmconfirm')).toBeNull();
    expect(act.calls).toEqual([]);
    document.querySelector<HTMLButtonElement>('.plan-research__filmbtn')!.click();
    expect(document.querySelector<HTMLElement>('.plan-research__filmconfirm')).not.toBeNull();
    expect(document.querySelector<HTMLElement>('.plan-research__fine')?.textContent).toContain('one picture or clip at most 10 MB');
    expect([...document.querySelectorAll('.plan-research__filmsteps li')].map((item) => item.textContent)).toEqual([
      'Open the address', 'Scroll down 600 pixels', 'Press the link “Pricing”',
    ]);
    const local = document.querySelector<HTMLElement>('.plan-research__filmlocal')!;
    expect(local.hidden).toBe(true);
    const input = document.querySelector<HTMLInputElement>('.plan-research__filmaddress')!;
    expect(input.value).toBe('https://www.pantryapps.example/pricing');
    input.value = 'http://localhost:3000/x';
    input.dispatchEvent(new Event('input'));
    expect(text('.plan-research__filmgoes')).toBe('This opens http://localhost:3000/x in GC\'s own browser, with no sign-in.');
    expect(local.hidden).toBe(false);
    expect(local.textContent).toBe('This address is on this computer or your local network.');
    input.value = 'ftp://example.test/';
    input.dispatchEvent(new Event('input'));
    expect(text('.plan-research__filmproblem')).toContain('GC films http and https pages only');
    expect(pressed('Start').getAttribute('aria-disabled')).toBe('true');
    input.value = 'http://localhost:3000/x';
    input.dispatchEvent(new Event('input'));
    expect(pressed('Start').getAttribute('aria-disabled')).toBeNull();
    const radios = [...document.querySelectorAll<HTMLInputElement>('.plan-research__filmradio')];
    expect(radios.map((radio) => radio.value)).toEqual(['stills', 'clip']);
    radios[1]!.checked = true;
    radios[1]!.dispatchEvent(new Event('change'));
    pressed('Start').click();
    await settle();
    expect(act.calls).toEqual(['film Q1 http://localhost:3000/x clip']);
    act.refuse(new PlanClientError('film_busy', 'this plan is filming', 409));
    await settle();
    expect(document.querySelector('.plan-research__filmconfirm')).not.toBeNull();
    expect(text('.plan-research__filmproblem')).toBe('GC is filming for this plan already: stop it, or wait for it to end.');
    pressed('Start').click();
    await settle();
    expect(act.calls.at(-1)).toBe('film Q1 http://localhost:3000/x clip');
    act.finish();
    await settle();
    expect(document.querySelector('.plan-research__filmconfirm')).toBeNull();
  });

  it('shows a done film with its label, address and the Pictures viewer, and keeps Stop reachable after its result was sorted', async () => {
    const act = actions();
    const figure = vi.fn((place: string, refs: readonly string[], label?: string) => {
      const node = document.createElement('div');
      node.className = 'stub-figure';
      node.textContent = `${place}|${refs.join(',')}|${label ?? ''}`;
      return node;
    });
    const done = filmRun({ state: 'done', running: false, endedAt: '2026-12-17T10:00:00.000Z', pictures: ['film-f1-desktop@1', 'film-f1-phone@1'] });
    const panel = mount(viewOf(act, [run({ state: 'done', running: false, endedAt: 't', result: result() })], { films: [done], figure }));
    expect(text('.plan-research__filmlabel')).toBe('Filmed from pantryapps.example, 17 Dec 2026');
    expect(text('.plan-research__filmaddr')).toBe('From https://www.pantryapps.example/pricing');
    expect(document.querySelector<HTMLAnchorElement>('.plan-research__filmlink')?.href).toBe('https://www.pantryapps.example/pricing');
    expect(figure).toHaveBeenCalledWith('research-film:F1', ['film-f1-desktop@1', 'film-f1-phone@1'], 'Filmed from pantryapps.example, 17 Dec 2026');
    expect(document.querySelector('.stub-figure')?.textContent).toBe('research-film:F1|film-f1-desktop@1,film-f1-phone@1|Filmed from pantryapps.example, 17 Dec 2026');
    // Sorted away while a film still runs: its Stop stays in the stage.
    const running = filmRun({ id: 'F2', state: 'filming', running: true, pictures: [] });
    panel.update(viewOf(act, [run({ state: 'done', running: false, endedAt: 't', result: result(), sorted: { how: 'dropped', note: null, at: 't' } })], { films: [running], figure }));
    await vi.advanceTimersByTimeAsync(RESEARCH_ELSEWHERE_MS);
    expect(document.querySelector('.plan-research__result')).toBeNull();
    expect(text('.plan-research__filmchip')).toBe('Filming…');
    expect(text('.plan-research__filmstop')).toBe('Stop');
    pressed('Stop').click();
    await settle();
    expect(act.calls).toEqual(['stopFilm F2']);
    act.finish();
    await settle();
    expect(text('.plan-research__filmstop')).toBe('Stopping…');
    expect(pressed('Stopping…').getAttribute('aria-disabled')).toBe('true');
    panel.update(viewOf(act, [run({ state: 'done', running: false, endedAt: 't', result: result() })], { films: [filmRun({ id: 'F2', state: 'stopped', detail: null, running: false, endedAt: 't', pictures: [] })], figure }));
    expect(text('.plan-research__filmtrouble')).toContain('Filming stopped when you pressed Stop. Nothing was kept.');
    pressed('Put away').click();
    expect(document.querySelector('.plan-research__film')).toBeNull();
  });

  it('shows a Stop refusal in the panel when filming ended first, and says when film runs cannot be read', async () => {
    const act = actions();
    const running = filmRun({ id: 'F1', state: 'filming', running: true, pictures: [] });
    mount(viewOf(act, [run({ state: 'done', running: false, endedAt: 't', result: result() })], { films: [running], unreadableFilms: 1 }));
    expect(text('.plan-research__unreadable--films')).toBe("One filming can't be read by this version of Gru Command.");
    pressed('Stop').click();
    await settle();
    expect(act.calls).toEqual(['stopFilm F1']);
    act.refuse(new PlanClientError('film_ended', 'film F1 is not filming any more', 409));
    await settle();
    const status = document.querySelector<HTMLElement>('.plan-research__filmstatus')!;
    expect(status.textContent).toBe('That filming has ended already.');
    expect(status.getAttribute('role')).toBe('alert');
    expect(document.querySelector('.plan-research__filmstop')).not.toBeNull();
  });

  it('keeps an unreadable line when a result cannot be read, and holds a write\'s buttons without disabling them', () => {
    const act = actions();
    mount(viewOf(act, [], { unreadableResearch: 1 }));
    expect(text('.plan-research__unreadable')).toBe('One Research can\'t be read by this version of Gru Command.');
  });
});
