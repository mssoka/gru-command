// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PlanClientError,
  type PlanAnswerJson,
  type PlanBlueprintJson,
  type PlanBuildApprovedJson,
  type PlanBuildJson,
  type PlanConversationJson,
  type PlanMessageAboutJson,
  type PlanMessageJson,
  type PlanHelperRunJson,
  type PlanNoteJson,
  type PlanResearchRunJson,
  type ResearchAboutJson,
  type PlanNoteOnJson,
  type PlanQuestionJson,
  type PlanStreamEventJson,
  type PlanSummaryJson,
  type PlanViewJson,
  type PlanViewQuestionJson,
  PLAN_STREAM_QUIET_MS,
  PlanClient,
  parseStreamEvent,
} from '../lib/plan-client.js';
import type { BuildSummary, HeistState } from '../../../src/plans/build-status-types.js';
import type { PlanBoardView } from '../lib/board-protocol.js';
import { ownerPlanRows, type OwnerPrRow, type OwnerRow } from '../lib/owner-band.js';
import type { RoomCounts } from '../lib/plan-for-you.js';
import { boardPlanOf, ownerRowsOf } from './plan-for-you.test-support.js';
import { approvableNow } from '../lib/plan-waves.js';
import { PANTRY_AGREED, exampleDocument } from '../../mock/plan-examples.js';
import { PLANNER_NAME } from '../lib/plan-deck.js';
import { BLUEPRINT_EMPTY_TEXT, BLUEPRINT_SHOWN_EVENT, type BlueprintView, type PlanBlueprintParts } from './plan-blueprint.js';
import { PlanChapters } from './plan-chapters.js';
import { mountPlanDeck, type PlanDeckOptions } from './plan-deck.js';
import { ComposerBehaviorError, coarsePointerQuery, wireComposerBehavior } from './chat-composer-behavior.js';
import {
  LAST_PLAN_KEY,
  READER_FOLD_KEY,
  PlanRoomView,
  STUCK_READ_MS,
  allMergedOffer,
  archiveEffects,
  archiveWords,
  planIdFromPath,
  planPath,
  waitingQuestions,
  type PlanDeckMount,
  type PlanRoomClient,
} from './plan-room.js';

/** Every room a test made: stopped after it, so none reads on behind the
 * next test. A room left reading (a part that throws on a stand-in
 * document reads again at once, for ever) kept the worker from exiting. */
const madeRooms: PlanRoomView[] = [];

afterEach(() => {
  for (const room of madeRooms.splice(0)) room.stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.replaceChildren();
  document.body.className = '';
});

/** A test double of web/src/ui/plan-deck.ts's mountPlanDeck. */
function deckDouble() {
  const mounts: { root: HTMLElement; options: PlanDeckOptions }[] = [];
  const update = vi.fn();
  const destroy = vi.fn();
  const drafts = vi.fn(() => ({}));
  const notices = vi.fn(() => ({}));
  const asked = vi.fn();
  const mount: PlanDeckMount = (root, options) => {
    mounts.push({ root, options });
    root.append(Object.assign(document.createElement('div'), { className: 'deck-double' }));
    return { update, destroy, drafts, notices, asked, sending: vi.fn() };
  };
  return { mount, mounts, update, destroy };
}

const PLAN = 'plan-0000000000a1';
const OTHER = 'plan-0000000000b2';

function summary(id: string, name: string, openQuestions = 0): PlanSummaryJson {
  return {
    id, name, repo: null, status: 'planning', blueprintRevision: 0, createdAt: '2026-12-15T10:00:00.000Z', updatedAt: '2026-12-15T10:00:00.000Z',
    openQuestions, oldestWaitingAt: null, shape: null,
  };
}

function card(key: string, seq: number, extra: Partial<PlanViewQuestionJson> = {}): PlanViewQuestionJson {
  return {
    planId: PLAN,
    key,
    seq,
    status: 'open',
    cardRevision: 1,
    card: {
      kind: 'options',
      question: `Question ${key}?`,
      context: 'Why it matters.',
      tag: null,
      options: [
        { id: 'shared', label: 'A shared account', consequence: 'Needs a server.' },
        { id: 'local', label: 'On each phone', consequence: 'No server.' },
      ],
      recommendedOption: 'shared',
      recommendation: 'Keeps both in step.',
      keep: null,
    },
    answer: null,
    note: null,
    answeredBy: null,
    askedAt: '2026-12-15T10:00:00.000Z',
    answeredAt: null,
    parkedAt: null,
    changedSinceBlueprint: false,
    ...extra,
  };
}

function msg(id: number, author: PlanMessageJson['author'], body: string, questionKey: string | null = null): PlanMessageJson {
  return { id, planId: PLAN, author, questionKey, about: null, createdAt: '2026-12-15T10:00:00.000Z', deliveredAt: null, body };
}

/** A promise the test settles when it chooses: a slow read or write. */
function gate<T>() {
  let open: (value: T) => void = () => undefined;
  let fail: (error: unknown) => void = () => undefined;
  const promise = new Promise<T>((resolve, reject) => {
    open = resolve;
    fail = reject;
  });
  return { promise, open, fail };
}

/** Every element that could take the focus, outside `inside`: not hidden,
 * not disabled and not under an inert element. */
function focusableOutside(inside: Element): string[] {
  return [...document.querySelectorAll<HTMLElement>('a[href], button, input, select, textarea, [tabindex]')]
    .filter((node) => !inside.contains(node) && node.closest('[inert]') === null && node.closest('[hidden]') === null)
    .filter((node) => !(node as HTMLButtonElement).disabled)
    .map((node) => `${node.tagName.toLowerCase()}${node.id === '' ? '' : `#${node.id}`} ${node.textContent?.trim() ?? ''}`.trim());
}

interface OpenStream {
  readonly planId: string;
  readonly onEvent: (event: PlanStreamEventJson) => void;
  readonly signal: AbortSignal;
  readonly end: () => void;
  readonly fail: (error: unknown) => void;
}

function harness(options: { path?: string | null; all?: boolean; mountDeck?: PlanDeckMount; stored?: string; reconnectDelaysMs?: readonly number[]; stuckReadMs?: number; blueprintParts?: PlanBlueprintParts; cardAsked?: string | null; deckAsked?: boolean; buildAsked?: boolean } = {}) {
  const views = new Map<string, PlanViewJson>([
    [PLAN, {
      plan: { ...summary(PLAN, 'Pantry Pal'), blueprintRevision: 3 },
      blueprint: { planId: PLAN, revision: 3, createdAt: 't', format: 1, body: '# Pantry Pal\n\n## Requirements\n\n- **R1** Both phones agree.' },
      questions: [
        card('data-storage', 1),
        card('sign-in', 2, { card: { kind: 'keep', question: 'How do you sign in?', context: 'c', tag: 'cheap to change', options: [], recommendedOption: null, recommendation: 'r', keep: 'Emailed link' } }),
        card('parked-one', 3, { parkedAt: '2026-12-15T11:00:00.000Z' }),
        card('done', 4, { status: 'answered', answer: { kind: 'option', optionId: 'local' }, note: 'keep it cheap', answeredBy: 'planner', answeredAt: 't' }),
        card('gone', 5, { status: 'withdrawn' }),
      ],
      marks: [],
      notes: [],
      unreadableNotes: 0, helpers: [], unreadableHelpers: 0, research: [], unreadableResearch: 0, researchSearch: true,
    }],
    [OTHER, { plan: summary(OTHER, 'Invoice export'), blueprint: null, questions: [], marks: [], notes: [], unreadableNotes: 0, helpers: [], unreadableHelpers: 0, research: [], unreadableResearch: 0, researchSearch: true }],
  ]);
  const conversations = new Map<string, PlanMessageJson[]>([
    [PLAN, [msg(1, 'owner', 'A pantry app <b>for us</b>'), msg(2, 'planner', 'Got it. **Two** questions.'), msg(3, 'notice', 'Margo stopped before she finished.')]],
    [OTHER, []],
  ]);
  const record = (planId: string, key: string, change: (question: PlanViewQuestionJson) => PlanViewQuestionJson): PlanViewQuestionJson => {
    const view = views.get(planId)!;
    const questions = view.questions.map((question) => (question.key === key ? change(question) : question));
    views.set(planId, { ...view, questions });
    return questions.find((question) => question.key === key)!;
  };
  let owed = 0;
  let owedAnswers = 0;
  let nextId = 10;
  // Her turn as the messages route reports it: a message about the
  // Blueprint starts one, as GC does.
  let turnState: 'idle' | 'thinking' = 'idle';
  const streams: OpenStream[] = [];
  const client = {
    list: vi.fn(async () => [summary(PLAN, 'Pantry Pal', 3), summary(OTHER, 'Invoice export')]),
    create: vi.fn(async (input: { name: string; repo?: string | null }) => {
      const id = 'plan-0000000000c3';
      views.set(id, { plan: { ...summary(id, input.name), repo: input.repo ?? null }, blueprint: null, questions: [], marks: [], notes: [], unreadableNotes: 0, helpers: [], unreadableHelpers: 0, research: [], unreadableResearch: 0, researchSearch: true });
      conversations.set(id, []);
      return views.get(id)!.plan;
    }),
    view: vi.fn(async (planId: string, _cancel?: AbortSignal) => {
      const view = views.get(planId);
      if (view === undefined) throw new PlanClientError('plan_not_found', 'no such plan', 404);
      return view;
    }),
    messages: vi.fn(async (planId: string, after?: number, _cancel?: AbortSignal): Promise<PlanConversationJson> => ({
      messages: (conversations.get(planId) ?? []).filter((message) => message.id > (after ?? 0)),
      turn: { state: turnState, partial: '' },
      owed,
      owedAnswers,
    })),
    say: vi.fn(async (planId: string, text: string, questionKey?: string | null) => {
      const message = { ...msg(nextId++, 'owner', text, questionKey ?? null), planId };
      conversations.get(planId)!.push(message);
      return { message, turn: { state: 'thinking' as const, partial: '' } };
    }),
    retry: vi.fn(async () => ({ state: 'queued' as const, partial: '' })),
    mediaMessage: vi.fn(async (): Promise<Blob> => new Blob([new Uint8Array([1])], { type: 'image/png' })),
    // The build view as a GC with no build plan to hand over sends it.
    build: vi.fn(async (planId: string): Promise<PlanBuildJson> => ({
      planId, revision: views.get(planId)?.blueprint?.revision ?? 0, shape: null, sha256: null, repo: null, holds: [], limits: [], heists: [], dropped: [],
      blueprintFile: { path: '.gru-command/plans/plan.md', current: false }, approvals: [], mergedBy: 'owner', notesWaiting: [],
    })),
    approveBuild: vi.fn(async (): Promise<PlanBuildApprovedJson> => { throw new PlanClientError('build_not_ready', 'nothing to approve', 409); }),
    // As GC's route (#808): the next version, agreed.
    agreeBlueprint: vi.fn(async (_planId: string, input: { revision: number; sha256: string }) => ({ revision: input.revision + 1 })),
    // Archives on the plan as the route does, so a read after it sees it.
    archive: vi.fn(async (planId: string) => {
      const view = views.get(planId)!;
      const plan = { ...view.plan, status: 'archived' as const };
      views.set(planId, { ...view, plan });
      return plan;
    }),
    // Both record on the plan as the routes do, so a read after them sees it.
    answer: vi.fn(async (planId: string, key: string, input: { answer: PlanAnswerJson; note?: string | null; cardRevision: number }) =>
      record(planId, key, (question) => ({ ...question, status: 'answered', answer: input.answer, note: input.note ?? null, answeredBy: 'owner', answeredAt: 't' }))),
    park: vi.fn(async (planId: string, key: string) => record(planId, key, (question) => ({ ...question, parkedAt: '2026-12-15T12:00:00.000Z' }))),
    // Marks record on the plan as the routes do, and start no turn (card answers do).
    keep: vi.fn(async (planId: string, key: string, _revision: number) => {
      const mark = { kind: 'kept' as const, key, text: `Kept ${key}.`, markedAt: 't' };
      const view = views.get(planId)!;
      views.set(planId, { ...view, marks: [...view.marks, mark] });
      return mark;
    }),
    star: vi.fn(async (planId: string, key: string, starred: boolean) => {
      const view = views.get(planId)!;
      const mark = { kind: 'starred' as const, key, text: `Starred ${key}.`, markedAt: 't' };
      views.set(planId, { ...view, marks: starred ? [...view.marks, mark] : view.marks.filter((entry) => entry.key !== key) });
      return starred ? mark : null;
    }),
    sayAbout: vi.fn(async (planId: string, text: string, about: PlanMessageAboutJson) => {
      const message = { ...msg(nextId++, 'owner', text), planId, about };
      conversations.get(planId)!.push(message);
      turnState = 'thinking';
      owed = 1;
      return { message, turn: { state: 'thinking' as const, partial: '' } };
    }),
    // Notes record on the plan as the routes do; only sending starts a turn.
    addNote: vi.fn(async (planId: string, text: string, on: PlanNoteOnJson) => {
      const view = views.get(planId)!;
      const note: PlanNoteJson = { id: `N${view.notes.length + 1}`, from: 'owner', finding: null, research: null, text, on, status: 'draft', addedAt: 't', sent: null, closing: null, earlier: [] };
      views.set(planId, { ...view, notes: [...view.notes, note] });
      return note;
    }),
    changeNote: vi.fn(async (planId: string, id: string, text: string) => {
      const view = views.get(planId)!;
      views.set(planId, { ...view, notes: view.notes.map((note) => (note.id === id ? { ...note, text } : note)) });
      return views.get(planId)!.notes.find((note) => note.id === id)!;
    }),
    withdrawNote: vi.fn(async (planId: string, id: string) => {
      const view = views.get(planId)!;
      views.set(planId, { ...view, notes: view.notes.filter((note) => note.id !== id) });
    }),
    reopenNote: vi.fn(async (planId: string, id: string) => {
      const view = views.get(planId)!;
      views.set(planId, { ...view, notes: view.notes.map((note) => (note.id === id && note.closing !== null ? { ...note, status: 'draft', closing: null, sent: null, earlier: [note.closing] } : note)) });
      return views.get(planId)!.notes.find((note) => note.id === id)!;
    }),
    research: vi.fn(async (planId: string, question: string, about: ResearchAboutJson): Promise<PlanResearchRunJson> => {
      const view = views.get(planId)!;
      const run: PlanResearchRunJson = {
        id: `Q${view.research.length + 1}`, revision: view.blueprint?.revision ?? 1, startedAt: 't', question, about,
        search: view.researchSearch, state: 'waiting', detail: null, endedAt: null, pages: [], queries: [], result: null, sorted: null, running: true,
      };
      views.set(planId, { ...view, research: [...view.research, run] });
      return run;
    }),
    stopResearch: vi.fn(async (planId: string, runId: string): Promise<PlanResearchRunJson> => {
      const view = views.get(planId)!;
      views.set(planId, { ...view, research: view.research.map((run) => (run.id === runId ? { ...run, state: 'stopped' as const, detail: null, endedAt: 't', running: false } : run)) });
      return views.get(planId)!.research.find((run) => run.id === runId)!;
    }),
    sortResearch: vi.fn(async (planId: string, runId: string, how: 'note' | 'dropped') => {
      const view = views.get(planId)!;
      let note: PlanNoteJson | null = null;
      const updated = view.research.map((run) => {
        if (run.id !== runId) return run;
        return { ...run, sorted: { how, note: how === 'note' ? `N${view.notes.length + 1}` : null, at: 't' } };
      });
      const run = updated.find((candidate) => candidate.id === runId)!;
      if (how === 'note') {
        note = {
          id: `N${view.notes.length + 1}`, from: 'research', finding: null, research: { run: runId }, text: run.result?.answer ?? '',
          on: { part: 'card', key: 'data-storage', quote: 'Question data-storage?', occurrence: null, revision: view.blueprint?.revision ?? 1 },
          status: 'draft', addedAt: 't', sent: null, closing: null, earlier: [],
        };
        views.set(planId, { ...view, research: updated, notes: [...view.notes, note] });
      } else views.set(planId, { ...view, research: updated });
      return { run, note };
    }),
    sendNotes: vi.fn(async (planId: string) => {
      const view = views.get(planId)!;
      const tray = view.notes.filter((note) => note.status === 'draft');
      const message: PlanMessageJson = { ...msg(nextId++, 'owner', tray.length === 1 ? 'Here is a note on the Blueprint.' : `Here are ${tray.length} notes on the Blueprint.`), planId, about: { kind: 'notes', notes: tray.map((note) => note.id), revision: 3 } };
      conversations.get(planId)!.push(message);
      const sent = { at: 't', messageId: message.id, revision: 3 };
      views.set(planId, { ...view, notes: view.notes.map((note) => (note.status === 'draft' ? { ...note, status: 'sent', sent } : note)) });
      turnState = 'thinking';
      owed = 1;
      return { message, notes: views.get(planId)!.notes.filter((note) => note.sent === sent), turn: { state: 'thinking' as const, partial: '' } };
    }),
    revisions: vi.fn(async (_planId: string) => [{ planId: PLAN, revision: 3, createdAt: 't', format: 1 as const, shape: null, chars: 60 }]),
    blueprint: vi.fn(async (planId: string, revision: number) => ({ ...views.get(planId)!.blueprint!, revision })),
    repositories: vi.fn(async () => [{ name: 'shop', displayName: 'Shop app' }]),
    stream: vi.fn((planId: string, onEvent: (event: PlanStreamEventJson) => void, signal: AbortSignal) =>
      new Promise<void>((resolve, reject) => {
        streams.push({ planId, onEvent, signal, end: resolve, fail: reject });
      })),
  };
  let path: string | null = options.path === undefined ? PLAN : options.path;
  let all = options.all ?? false;
  const router = {
    current: () => path,
    go: vi.fn((planId: string, _replace: boolean) => { path = planId; all = false; }),
    all: () => all,
    goAll: vi.fn(() => { path = null; all = true; }),
    listen: vi.fn((_onChange: () => void) => undefined),
  };
  const store = new Map<string, string>(options.stored === undefined ? [] : [[LAST_PLAN_KEY, options.stored]]);
  const storage = { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value); } };
  // The page as plan.html lays it out: the top bar with the PLAN | BUILD
  // links, the picker and the theme toggle, then the room.
  const root = document.createElement('div');
  const pickerRoot = document.createElement('div');
  const bar = document.createElement('header');
  const rooms = document.createElement('nav');
  for (const [href, text] of [['/plan', 'PLAN'], ['/', 'BUILD']] as const) rooms.append(Object.assign(document.createElement('a'), { href, textContent: text }));
  const theme = Object.assign(document.createElement('button'), { id: 'theme-toggle', textContent: 'theme' });
  bar.append(rooms, pickerRoot, theme);
  const main = document.createElement('main');
  // FOR YOU above the room, as plan.html has it (owner ruling 2026-12-19,
  // option A).
  const forYouRoot = document.createElement('section');
  forYouRoot.id = 'plan-for-you';
  main.append(forYouRoot, root);
  document.body.append(bar, main);
  const onUnauthorized = vi.fn();
  const counts: RoomCounts[] = [];
  const view = new PlanRoomView({
    root,
    pickerRoot,
    forYouRoot,
    onCounts: (said) => { counts.push(said); },
    client: client as unknown as PlanRoomClient,
    router,
    storage,
    mountDeck: options.mountDeck ?? deckDouble().mount,
    onUnauthorized,
    reconnectDelaysMs: options.reconnectDelaysMs ?? [0],
    ...(options.stuckReadMs === undefined ? {} : { stuckReadMs: options.stuckReadMs }),
    ...(options.blueprintParts === undefined ? {} : { blueprintParts: options.blueprintParts }),
    ...(options.cardAsked === undefined ? {} : { cardAsked: options.cardAsked }),
    ...(options.deckAsked === undefined ? {} : { deckAsked: options.deckAsked }),
    ...(options.buildAsked === undefined ? {} : { buildAsked: options.buildAsked }),
  });
  madeRooms.push(view);
  const $ = <T extends HTMLElement = HTMLElement>(selector: string): T => root.querySelector<T>(selector) ?? pickerRoot.querySelector<T>(selector) ?? forYouRoot.querySelector<T>(selector)!;
  /** BUILD's rows, as the board snapshot would carry them for the plans
   * as they stand now (with `extra` rows, a ready pull request say). */
  const forYou = (extra: readonly OwnerRow[] = []): void => {
    const plans = [...views.values()].filter((plan) => plan.plan.status === 'planning').map((plan) => boardPlanOf(plan));
    view.setOwnerRows([...ownerRowsOf(...plans), ...extra]);
  };
  /** FOR YOU's row of a kind, on the band. */
  const fyRow = (kind: string): HTMLElement | null => forYouRoot.querySelector<HTMLElement>(`.plan-fy__row[data-kind="${kind}"]`);
  /** FOR YOU's "Answer the questions": the deck, at the first card that waits. */
  const answerQuestions = (): void => {
    forYou();
    const button = fyRow('questions')?.querySelector<HTMLButtonElement>('.plan-fy__act') ?? null;
    if (button === null) throw new Error('FOR YOU lists no questions row for the plan shown');
    button.click();
  };
  const text = (selector: string): string => $(selector).textContent ?? '';
  /** The header's plan menu, opened and read as [label, ...rows] per
   * group; a row is its plan's name and how it stands. */
  const openMenu = (): void => { if ($('#plan-menu').hidden) $<HTMLButtonElement>('#plan-picker').click(); };
  const rowWords = (row: Element): string => [...row.querySelectorAll('span')].map((part) => part.textContent ?? '').join(' | ');
  const menuGroups = (): string[][] => [...$('#plan-menu').querySelectorAll('.plan-menu__group')]
    .map((group) => [group.getAttribute('aria-label') ?? '', ...[...group.querySelectorAll('a')].map(rowWords)]);
  const findInMenu = (query: string): void => {
    const search = $<HTMLInputElement>('#plan-menu-search');
    search.value = query;
    search.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const stream = (): OpenStream => streams.at(-1)!;
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  };
  return {
    view, root, client, router, store, streams, stream, $, text, settle, onUnauthorized, views, conversations,
    forYouRoot, forYou, fyRow, answerQuestions, counts, openMenu, menuGroups, findInMenu, rowWords,
    setOwed: (value: number) => { owed = value; },
    setOwedAnswers: (value: number) => { owedAnswers = value; },
    setPath: (value: string | null, toAll = false) => { path = value; all = toAll; },
    /** The bubbles of the recorded conversation, in order. */
    said: (): string[] => [...root.querySelectorAll<HTMLElement>('#plan-log .plan-msg')].map((node) => node.textContent ?? ''),
  };
}

describe('the Plan room page', () => {
  it('shows the plan the address names: the conversation, the Blueprint, what waits and what was decided', async () => {
    const h = harness();
    await h.view.start();
    expect(h.client.view).toHaveBeenCalledWith(PLAN);
    expect(h.store.get(LAST_PLAN_KEY)).toBe(PLAN);
    // The picker lists every plan; what waits on the owner in each is
    // FOR YOU's count, once BUILD's rows are known (owner ruling 2026-12-19,
    // option A).
    h.openMenu();
    expect(h.text('#plan-picker')).toBe('Pantry Pal');
    expect(h.menuGroups()).toEqual([['In progress', 'Pantry Pal | Decide · 3 for you', 'Invoice export | Shape · not started']]);
    expect(h.forYouRoot.hidden).toBe(true);
    h.forYou();
    expect(h.menuGroups()).toEqual([['Needs you', 'Pantry Pal | 1 for you'], ['In progress', 'Invoice export | Shape · not started']]);
    expect(h.text('#plan-picker')).toBe('Pantry Pal · 1 for you');
    expect(h.$('#plan-menu [aria-current="page"]').dataset['planId']).toBe(PLAN);
    // The conversation: the owner's words as text (never HTML), hers as
    // formatted text, GC's notice as its own line.
    const bubbles = [...h.root.querySelectorAll<HTMLElement>('#plan-log .plan-msg:not(#plan-live)')];
    expect(bubbles.map((bubble) => bubble.className)).toEqual([
      'plan-msg plan-msg--owner', 'plan-msg plan-msg--planner', 'plan-msg plan-msg--notice',
    ]);
    expect(bubbles[0]!.textContent).toBe('A pantry app <b>for us</b>');
    expect(bubbles[0]!.querySelector('b')).toBeNull();
    expect(bubbles[1]!.querySelector('strong')?.textContent).toBe('Two');
    expect(h.text('#plan-scope')).toBe(`This is ${PLANNER_NAME}'s conversation about Pantry Pal only. Factory alerts and the Gru chat stay in BUILD.`);
    expect(h.text('#plan-turn')).toBe('ready');
    // The Blueprint, formatted, with its revision.
    expect(h.text('#plan-doc-title')).toBe('Blueprint · version 3');
    expect(h.$('#plan-doc-body').querySelector('.md-h1')?.textContent).toBe('Pantry Pal');
    expect(h.$('#plan-doc-body').querySelector('li')?.textContent).toBe('R1 Both phones agree.');
    // What waits is FOR YOU's, above the room: BUILD's one row for the
    // plan's cards; answered ones under Decided; a withdrawn card nowhere.
    // No chip and no Answer the deck in the Blueprint's header.
    expect(h.forYouRoot.hidden).toBe(false);
    expect(h.text('#plan-fy-headline')).toBe('1 thing waits on you in Pantry Pal');
    expect([...h.forYouRoot.querySelectorAll<HTMLElement>('.plan-fy__row')].map((row) => [row.dataset['kind'], row.querySelector('.plan-fy__title')?.textContent, row.querySelector('.plan-fy__act')?.getAttribute('aria-label')])).toEqual([
      ['questions', `${PLANNER_NAME} has 3 questions on Pantry Pal`, 'Answer the questions'],
    ]);
    expect(h.root.querySelector('#plan-waiting-count, #plan-deck-open, #plan-wait-pop, #plan-waiting')).toBeNull();
    const decided = [...h.root.querySelectorAll<HTMLElement>('#plan-decided .plan-q')];
    expect(decided.map((row) => row.textContent)).toEqual([
      `Question done?On each phone${PLANNER_NAME} recorded it from what you saidYour note: keep it cheap`,
    ]);
    expect(h.root.textContent).not.toContain('Question gone?');
    expect(h.stream().planId).toBe(PLAN);
  });

  it('opens the plan this browser showed last at a bare /plan, else the newest, and puts it in the address', async () => {
    const last = harness({ path: null, stored: OTHER });
    await last.view.start();
    expect(last.router.go).toHaveBeenCalledWith(OTHER, true);
    expect(last.view.shownPlanId).toBe(OTHER);
    expect(last.text('#plan-doc-body')).toContain('No Blueprint yet.');
    last.forYou();
    expect([last.forYouRoot.dataset['state'], last.text('#plan-fy-headline')]).toEqual(['clear', 'Nothing waits on you in Invoice export']);

    const newest = harness({ path: null, stored: 'plan-gone' });
    await newest.view.start();
    expect(newest.router.go).toHaveBeenCalledWith(PLAN, true);
  });

  it('says so when the address names a plan that is not here', async () => {
    const h = harness({ path: 'plan-ffffffffffff' });
    await h.view.start();
    expect(h.$('.plan-room__notice').hidden).toBe(false);
    expect(h.text('.plan-room__notice')).toBe('This plan is not here. Pick another one above, or start a new plan.');
    expect(h.$('.plan-room__panes').hidden).toBe(true);
    // The picker lists the plans that exist, and asks for one: it never
    // names the missing plan as if it were there.
    expect(h.text('#plan-picker')).toBe('Pick a plan');
    h.openMenu();
    expect(h.menuGroups().flatMap(([, ...rows]) => rows)).toEqual(['Pantry Pal | Decide · 3 for you', 'Invoice export | Shape · not started']);
    expect(h.$('#plan-menu').querySelector('[aria-current]')).toBeNull();
  });

  it('says only to start a new plan when the address names a plan that is not here and there are none', async () => {
    const h = harness({ path: 'plan-ffffffffffff' });
    h.client.list.mockResolvedValueOnce([]);
    await h.view.start();
    expect(h.text('.plan-room__notice')).toBe('This plan is not here. Start a new plan.');
    expect(h.$('.plan-menu').hidden).toBe(true);
  });

  it('lists the plan just shown when the list does not have it yet, by its own name', async () => {
    const h = harness();
    h.client.list.mockResolvedValueOnce([summary(OTHER, 'Invoice export')]);
    await h.view.start();
    h.openMenu();
    expect(h.menuGroups()).toEqual([['In progress', 'Pantry Pal | Shape · drafting', 'Invoice export | Shape · not started']]);
    expect(h.$('#plan-menu [aria-current="page"]').dataset['planId']).toBe(PLAN);
  });

  it('keeps a focused Blueprint control in view when a plan read inserts content above it', async () => {
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(900);
    let visible = true;
    let moveOnRead = false;
    const scrolled = vi.fn();
    const h = harness({
      blueprintParts: {
        sections: () => ({
          update: () => { if (moveOnRead) visible = false; },
          dispose: () => {},
        }),
      },
    });
    await h.view.start();
    const docBody = h.$('#plan-doc-body');
    const probe = document.createElement('button');
    probe.type = 'button';
    probe.textContent = 'Expand';
    docBody.append(probe);
    probe.focus();
    Object.defineProperty(probe, 'getBoundingClientRect', {
      configurable: true,
      value: () => DOMRect.fromRect({ x: 0, y: visible ? 100 : -120, width: 80, height: 30 }),
    });
    probe.scrollIntoView = scrolled;
    // A read brings a new version whose build plan lands above the flow,
    // pushing the focused control off screen as it draws.
    moveOnRead = true;
    h.client.view.mockImplementationOnce(async () => {
      const view = h.views.get(PLAN)!;
      return { ...view, blueprint: { ...view.blueprint!, revision: 4 } };
    });
    h.stream().onEvent({ type: 'plan' });
    await h.settle();
    expect(h.text('#plan-doc-title')).toBe('Blueprint · version 4');
    expect(document.activeElement, 'focus kept').toBe(probe);
    expect(scrolled).toHaveBeenCalledWith({ block: 'nearest' });
    // A control already scrolled out of sight before the read is not yanked back.
    scrolled.mockClear();
    h.stream().onEvent({ type: 'plan' });
    await h.settle();
    expect(scrolled).not.toHaveBeenCalled();
  });

  it('keeps a focused Blueprint control in sight of the chapter card, which scrolls inside the window', async () => {
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(900);
    let top = 300;
    let moveTo: number | null = null;
    const scrolled = vi.fn();
    const h = harness({
      blueprintParts: {
        sections: () => ({
          update: () => { if (moveTo !== null) top = moveTo; },
          dispose: () => {},
        }),
      },
    });
    await h.view.start();
    // The chapter card scrolls between 200 and 700 px of a 900 px window.
    Object.defineProperty(h.$('#plan-chapter-panel'), 'getBoundingClientRect', {
      configurable: true,
      value: () => DOMRect.fromRect({ x: 0, y: 200, width: 600, height: 500 }),
    });
    const probe = document.createElement('button');
    probe.type = 'button';
    probe.textContent = 'Expand';
    h.$('#plan-doc-body').append(probe);
    probe.focus();
    Object.defineProperty(probe, 'getBoundingClientRect', {
      configurable: true,
      value: () => DOMRect.fromRect({ x: 0, y: top, width: 80, height: 30 }),
    });
    probe.scrollIntoView = scrolled;
    const read = async (): Promise<void> => {
      h.client.view.mockImplementationOnce(async () => {
        const view = h.views.get(PLAN)!;
        return { ...view, blueprint: { ...view.blueprint!, revision: view.blueprint!.revision + h.client.view.mock.calls.length } };
      });
      h.stream().onEvent({ type: 'plan' });
      await h.settle();
    };
    // A read pushes it below the card's foot, still inside the window: it
    // is brought back into the card.
    moveTo = 750;
    await read();
    expect(scrolled).toHaveBeenCalledWith({ block: 'nearest' });
    // One the card had scrolled out of sight, above it, is not yanked back.
    scrolled.mockClear();
    top = 100;
    moveTo = 50;
    await read();
    expect(scrolled).not.toHaveBeenCalled();
  });

  it('shows an archived plan\'s open cards without the coral "for you": nothing there can be answered', async () => {
    const h = harness();
    const view = h.views.get(PLAN)!;
    h.views.set(PLAN, { ...view, plan: { ...view.plan, status: 'archived' } });
    await h.view.start();
    // BUILD sends no archived plan: FOR YOU says nothing waits there.
    h.forYou();
    expect([h.forYouRoot.dataset['state'], h.text('#plan-fy-headline')]).toEqual(['clear', 'Nothing waits on you in Pantry Pal']);
    // She takes no more messages there: a quiet "archived", never a green "ready".
    expect(h.text('#plan-turn')).toBe('archived');
    expect(h.$('#plan-turn').dataset['state']).toBe('archived');
    // A plan in planning keeps the coral: those cards wait on the owner.
    await h.view.show(OTHER);
    await h.view.show(PLAN);
    h.views.set(PLAN, view);
    h.stream().onEvent({ type: 'plan' });
    await h.settle();
    h.forYou();
    expect([h.forYouRoot.dataset['state'], h.fyRow('questions')?.dataset['tone']]).toEqual(['question', 'question']);
    expect(h.text('#plan-turn')).toBe('ready');
  });

  it('switches plan from the picker: the address follows, the old stream closes', async () => {
    const h = harness();
    await h.view.start();
    const first = h.stream();
    h.openMenu();
    h.$(`#plan-menu [data-plan-id="${OTHER}"]`).click();
    await h.settle();
    expect(h.$('#plan-menu').hidden).toBe(true);
    expect(document.activeElement?.id).toBe('plan-picker');
    expect(h.router.go).toHaveBeenCalledWith(OTHER, false);
    expect(first.signal.aborted).toBe(true);
    expect(h.stream().planId).toBe(OTHER);
    expect(h.text('#plan-scope')).toContain('about Invoice export only');
  });

  it('starts a plan from the form, with a managed repository when one is chosen, and opens it', async () => {
    const h = harness({ path: null });
    h.client.list.mockResolvedValueOnce([]);
    await h.view.start();
    // No plans yet: the form is the page.
    expect(h.$('#plan-new-form').hidden).toBe(false);
    await h.settle();
    expect([...h.$<HTMLSelectElement>('#plan-new-repo').options].map((option) => option.textContent)).toEqual(['No repository yet', 'Shop app (shop)']);
    h.$<HTMLButtonElement>('#plan-new-start').click();
    await h.settle();
    expect(h.client.create).not.toHaveBeenCalled();
    expect(h.text('.plan-new__status')).toBe('Give the plan a name first.');
    h.$<HTMLInputElement>('#plan-new-name').value = '  Garden planner ';
    h.$<HTMLSelectElement>('#plan-new-repo').value = 'shop';
    h.$<HTMLButtonElement>('#plan-new-start').click();
    await h.settle();
    expect(h.client.create).toHaveBeenCalledWith({ name: 'Garden planner', repo: 'shop' });
    expect(h.router.go).toHaveBeenCalledWith('plan-0000000000c3', false);
    expect(h.view.shownPlanId).toBe('plan-0000000000c3');
    expect(h.$('#plan-new-form').hidden).toBe(true);
    expect(h.text('#plan-log')).toContain(`Tell ${PLANNER_NAME} the idea`);
  });

  it('offers "This is a game" only while no repository is picked, and starts a game plan with it', async () => {
    const h = harness({ path: null });
    h.client.list.mockResolvedValueOnce([]);
    await h.view.start();
    await h.settle();
    const game = h.$<HTMLInputElement>('#plan-new-game');
    const field = h.$('#plan-new-game-field');
    expect([field.hidden, game.checked, field.textContent]).toEqual([false, false, 'This is a game']);
    // A repository decides for itself ([game_dev] repos in config.toml).
    const repo = h.$<HTMLSelectElement>('#plan-new-repo');
    repo.value = 'shop';
    repo.dispatchEvent(new Event('change'));
    expect(field.hidden).toBe(true);
    repo.value = '';
    repo.dispatchEvent(new Event('change'));
    expect(field.hidden).toBe(false);
    game.checked = true;
    h.$<HTMLInputElement>('#plan-new-name').value = 'Moon Base';
    h.$<HTMLButtonElement>('#plan-new-start').click();
    await h.settle();
    expect(h.client.create).toHaveBeenCalledWith({ name: 'Moon Base', repo: null, game: true });
    // The next new plan starts unticked.
    expect(game.checked).toBe(false);
  });

  it('opens + New plan above a shown plan in a modal dialog, the room left where it is; Escape, Cancel or a press around it put it away and the focus back on + New plan (owner 2026-12-19)', async () => {
    const h = harness();
    await h.view.start();
    const form = h.$('#plan-new-form');
    // Not open, the form is out of sight and no dialog is up.
    expect([form.hidden, document.querySelector('dialog.plan-new-dialog[open]')]).toEqual([true, null]);
    for (const way of ['escape', 'cancel', 'around'] as const) {
      h.$<HTMLButtonElement>('#plan-new').click();
      const open = document.querySelector<HTMLDialogElement>('dialog.plan-new-dialog');
      expect([open?.open, open?.contains(form), form.hidden, open?.getAttribute('aria-labelledby'), document.getElementById('plan-new-title')?.textContent], way).toEqual([true, true, false, 'plan-new-title', 'Start a plan']);
      expect(document.activeElement, way).toBe(h.$('#plan-new-name'));
      expect(h.$<HTMLButtonElement>('#plan-new-form .pp-btn--secondary').hidden, way).toBe(false);
      if (way === 'escape') open!.dispatchEvent(new Event('cancel', { cancelable: true }));
      if (way === 'cancel') h.$<HTMLButtonElement>('#plan-new-form .pp-btn--secondary').click();
      if (way === 'around') open!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      expect([open!.open, form.hidden, document.activeElement], way).toEqual([false, true, h.$('#plan-new')]);
    }
    // A press inside the card is the card's.
    h.$<HTMLButtonElement>('#plan-new').click();
    h.$('#plan-new-name').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(form.hidden).toBe(false);
  });

  it('closes the New plan dialog on a press around it only while the form is as it opened: a typed name, a picked repository or the game switch keep it up, and Escape or Cancel still close it (lead 2026-12-19)', async () => {
    const h = harness();
    await h.view.start();
    const form = h.$('#plan-new-form');
    const dialog = (): HTMLDialogElement => document.querySelector<HTMLDialogElement>('dialog.plan-new-dialog')!;
    const around = (): void => { dialog().dispatchEvent(new MouseEvent('click', { bubbles: true })); };
    const name = h.$<HTMLInputElement>('#plan-new-name');
    const repo = h.$<HTMLSelectElement>('#plan-new-repo');
    const game = h.$<HTMLInputElement>('#plan-new-game');
    h.$<HTMLButtonElement>('#plan-new').click();
    await h.settle();
    const changes: readonly [string, () => void, () => void][] = [
      ['a typed name', () => { name.value = 'Garden'; }, () => { name.value = ''; }],
      ['a picked repository', () => { repo.value = 'shop'; repo.dispatchEvent(new Event('change')); }, () => { repo.value = ''; repo.dispatchEvent(new Event('change')); }],
      ['the game switch', () => { game.checked = true; }, () => { game.checked = false; }],
    ];
    for (const [what, change, undo] of changes) {
      change();
      around();
      expect([dialog().open, form.hidden], what).toEqual([true, false]);
      undo();
    }
    // Put back as it opened, a press around it closes it.
    around();
    expect([dialog().open, form.hidden, document.activeElement]).toEqual([false, true, h.$('#plan-new')]);
    // Typed into, Escape and Cancel still close it, the words kept for next time.
    for (const way of ['escape', 'cancel'] as const) {
      h.$<HTMLButtonElement>('#plan-new').click();
      name.value = 'Half a thought';
      if (way === 'escape') dialog().dispatchEvent(new Event('cancel', { cancelable: true }));
      else h.$<HTMLButtonElement>('#plan-new-form .pp-btn--secondary').click();
      expect([dialog().open, form.hidden, name.value], way).toEqual([false, true, 'Half a thought']);
    }
    // Opened again with those words, it is as it opened: a press around it closes it.
    h.$<HTMLButtonElement>('#plan-new').click();
    around();
    expect(dialog().open).toBe(false);
  });

  /** Nine plans: two live, one settled today, the rest over. */
  const manyPlans = (): PlanSummaryJson[] => {
    const doneAt = (daysAgo: number): string => new Date(Date.now() - daysAgo * 86_400_000).toISOString();
    const old = (id: string, name: string, open = 0): PlanSummaryJson => ({ ...summary(id, name, open), updatedAt: '2026-01-05T10:00:00.000Z' });
    const built = (id: string, name: string, at: string): PlanSummaryJson => ({
      ...old(id, name), blueprintRevision: 4, shape: 'agreed',
      build: { total: 3, merged: 3, ready: 0, failed: 0, held: 0, started: true, unreadable: false, approvable: false, doneAt: at },
    });
    return [
      built('plan-0000000000d4', 'Physio', doneAt(3)),
      old(PLAN, 'Pantry Pal', 3),
      { ...old('plan-0000000000e5', 'Old trip'), status: 'archived' },
      built('plan-0000000000f6', 'Bakery', doneAt(0)),
      old(OTHER, 'Invoice export'),
      built('plan-000000000107', 'Garden', doneAt(9)),
      { ...old('plan-000000000118', 'Trip photos'), status: 'archived' },
      { ...old('plan-000000000129', 'Chess club'), status: 'archived' },
      built('plan-00000000013a', 'Weather', doneAt(20)),
    ];
  };

  it('lists only the live plans in the menu, in BUILD\'s order; the cold and archived ones are found by the search and wait in All plans (owner 2026-12-25)', async () => {
    const h = harness();
    h.client.list.mockResolvedValue(manyPlans());
    await h.view.start();
    h.forYou();
    h.openMenu();
    expect(h.menuGroups()).toEqual([
      ['Needs you', 'Pantry Pal | 1 for you'],
      ['In progress', 'Invoice export | Shape · not started'],
      ['Settled', 'Bakery | settled today'],
    ]);
    expect(h.rowWords(h.$('.plan-menu__all'))).toBe('All plans | 9');
    expect(h.$('.plan-menu__all').getAttribute('href')).toBe('/plan?all=1');
    // The search finds every plan, the ones that are over too.
    expect(document.activeElement?.id).toBe('plan-menu-search');
    h.findInMenu('TRIP');
    expect(h.menuGroups()).toEqual([['Archived', 'Old trip | archived', 'Trip photos | archived']]);
    h.findInMenu('photos trip');
    expect(h.menuGroups()).toEqual([['Archived', 'Trip photos | archived']]);
    h.findInMenu('zzz');
    expect([h.menuGroups(), h.text('#plan-menu .plan-list__none')]).toEqual([[], 'No plan has that name.']);
    // Enter opens the first plan found.
    h.findInMenu('invoice');
    h.$('#plan-menu-search').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await h.settle();
    expect(h.view.shownPlanId).toBe(OTHER);
  });

  it('keeps an archived plan on screen in the menu, first and marked, and names it on the button', async () => {
    const h = harness();
    h.views.set(PLAN, { ...h.views.get(PLAN)!, plan: { ...h.views.get(PLAN)!.plan, status: 'archived' } });
    h.client.list.mockResolvedValue(manyPlans());
    await h.view.start();
    h.openMenu();
    expect(h.text('#plan-picker')).toBe('Pantry Pal · archived');
    expect(h.menuGroups()[0]).toEqual(['Open now', 'Pantry Pal | archived']);
    expect(h.$('#plan-menu [aria-current="page"]').dataset['planId']).toBe(PLAN);
  });

  it('works the menu by the keys: arrows walk it, Escape puts it away with the focus back; a press outside closes it; few plans need no search', async () => {
    const h = harness();
    await h.view.start();
    h.openMenu();
    expect(h.$('#plan-menu-search').hidden).toBe(true);
    const key = (name: string): void => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })); };
    const at = (): string => (document.activeElement as HTMLElement).dataset['focus'] ?? '';
    expect(at()).toBe(`plan:${PLAN}`);
    key('ArrowDown');
    expect(at()).toBe(`plan:${OTHER}`);
    key('ArrowDown');
    key('ArrowDown');
    expect(at()).toBe('all');
    // The list read again under the focus keeps it.
    h.client.list.mockResolvedValueOnce([summary(PLAN, 'Pantry Pal', 1), summary(OTHER, 'Invoice import')]);
    await h.settle();
    expect(at()).toBe('all');
    key('Escape');
    expect([h.$('#plan-menu').hidden, h.$('#plan-picker').getAttribute('aria-expanded'), document.activeElement?.id]).toEqual([true, 'false', 'plan-picker']);
    h.openMenu();
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(h.$('#plan-menu').hidden).toBe(true);
  });

  it('opens All plans from the menu: every plan, the newest change first, with a search and filters; a plan pressed opens (owner 2026-12-25)', async () => {
    const h = harness();
    h.client.list.mockResolvedValue(manyPlans());
    await h.view.start();
    h.forYou();
    const first = h.stream();
    h.openMenu();
    h.$('.plan-menu__all').click();
    await h.settle();
    expect(h.router.goAll).toHaveBeenCalledTimes(1);
    // The plan is let go: no panes, no FOR YOU, no stream of it.
    expect([h.$('#plan-all').hidden, h.$('.plan-room__panes').hidden, h.forYouRoot.hidden, h.view.shownPlanId, first.signal.aborted]).toEqual([false, true, true, null, true]);
    expect([h.text('#plan-picker'), document.title]).toEqual(['All plans', 'All plans · Plan room']);
    const names = (): string[] => [...h.$('.plan-all__rows').querySelectorAll('.plan-list__name')].map((name) => name.textContent ?? '');
    const filters = (): string[] => [...h.$('.plan-all__filters').querySelectorAll('button')].map((button) => button.textContent ?? '');
    const press = (filter: string): void => { h.$(`[data-filter="${filter}"]`).click(); };
    expect(names()).toHaveLength(9);
    expect(names().slice(0, 4)).toEqual(['Bakery', 'Physio', 'Garden', 'Weather']);
    expect(filters()).toEqual(['All 9', 'Open 2', 'Done 4', 'Archived 3']);
    press('archived');
    expect(names()).toEqual(['Old trip', 'Trip photos', 'Chess club']);
    expect(h.$('[data-filter="archived"]').getAttribute('aria-pressed')).toBe('true');
    const search = h.$<HTMLInputElement>('#plan-all-search');
    search.value = 'physio';
    search.dispatchEvent(new Event('input'));
    expect([names(), h.text('#plan-all .plan-list__none')]).toEqual([[], 'No plan here has that name.']);
    press('all');
    expect(names()).toEqual(['Physio']);
    search.value = 'invoice';
    search.dispatchEvent(new Event('input'));
    h.$(`.plan-all__rows [data-plan-id="${OTHER}"]`).click();
    await h.settle();
    expect([h.$('#plan-all').hidden, h.$('.plan-room__panes').hidden, h.view.shownPlanId, document.activeElement?.id]).toEqual([true, false, OTHER, 'plan-picker']);
  });

  it('opens All plans when the address asks for it, not the last plan, and follows Back and Forward', async () => {
    const h = harness({ path: null, all: true, stored: PLAN });
    await h.view.start();
    await h.settle();
    expect([h.$('#plan-all').hidden, h.view.shownPlanId, h.router.go.mock.calls.length]).toEqual([false, null, 0]);
    expect(h.client.view).not.toHaveBeenCalled();
    const back = h.router.listen.mock.calls[0]![0];
    h.setPath(PLAN);
    back();
    await h.settle();
    expect([h.$('#plan-all').hidden, h.view.shownPlanId]).toEqual([true, PLAN]);
    h.setPath(null, true);
    back();
    await h.settle();
    expect([h.$('#plan-all').hidden, h.view.shownPlanId]).toEqual([false, null]);
  });

  it('leaves a press with a key held to the browser, which opens the plan in a new tab', async () => {
    const h = harness();
    await h.view.start();
    h.openMenu();
    const press = new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true });
    // Kept from the test page itself; the room must not have taken it.
    let taken = true;
    document.addEventListener('click', (event) => { taken = event.defaultPrevented; event.preventDefault(); }, { once: true });
    h.$(`#plan-menu [data-plan-id="${OTHER}"]`).dispatchEvent(press);
    expect([taken, h.view.shownPlanId]).toEqual([false, PLAN]);
    expect(h.$(`#plan-menu [data-plan-id="${OTHER}"]`).getAttribute('href')).toBe(`/plan/${OTHER}`);
  });

  it('reads the plan list when the room starts, after a plan is started or archived, and when the menu opens; a plan event reads the plan, its messages and its build only', async () => {
    const h = harness();
    await h.view.start();
    h.forYou();
    expect([h.client.list.mock.calls.length, h.text('#plan-picker')]).toEqual([1, 'Pantry Pal · 1 for you']);
    // A card is answered in another tab: the plan event reads the plan, and
    // the picker's counts follow BUILD's rows.
    const view = h.views.get(PLAN)!;
    h.views.set(PLAN, { ...view, questions: view.questions.map((question) => (question.key === 'data-storage' ? { ...question, status: 'answered' as const, answer: { kind: 'option' as const, optionId: 'local' }, answeredBy: 'owner' as const, answeredAt: 't' } : question)) });
    h.stream().onEvent({ type: 'plan' });
    await h.settle();
    expect([h.client.list.mock.calls.length, h.client.view.mock.calls.length, h.client.build.mock.calls.length]).toEqual([1, 2, 2]);
    expect(h.text('#plan-picker')).toBe('Pantry Pal · 1 for you');
    // The menu opens: one read, for the other plans' news.
    h.client.list.mockResolvedValueOnce([summary(PLAN, 'Pantry Pal', 2), summary(OTHER, 'Invoice export', 1)]);
    h.openMenu();
    await h.settle();
    expect([h.client.list.mock.calls.length, h.menuGroups()]).toEqual([2, [['Needs you', 'Pantry Pal | 1 for you'], ['In progress', 'Invoice export | Decide · 1 for you']]]);
    // Archived: the list is read again.
    h.$<HTMLButtonElement>('#plan-archive-open').click();
    document.querySelector<HTMLButtonElement>('.gru-modal__confirm')!.click();
    await h.settle();
    expect(h.client.list.mock.calls.length).toBe(3);
    // A plan started: and again.
    h.$<HTMLButtonElement>('#plan-new').click();
    h.$<HTMLInputElement>('#plan-new-name').value = 'Garden planner';
    h.$<HTMLButtonElement>('#plan-new-start').click();
    await h.settle();
    expect([h.view.shownPlanId, h.client.list.mock.calls.length]).toEqual(['plan-0000000000c3', 4]);
  });

  it('shows her words while she thinks: working talk, a tool, then her reply, until the recorded reply is read', async () => {
    const h = harness();
    await h.view.start();
    const live = h.$('#plan-live');
    expect(live.hidden).toBe(true);
    h.stream().onEvent({ type: 'turn', state: 'thinking', partial: '' });
    expect(live.hidden).toBe(false);
    expect(live.textContent).toBe(`${PLANNER_NAME} is thinking…`);
    expect(h.text('#plan-turn')).toBe('thinking');
    h.stream().onEvent({ type: 'delta', text: 'Reading the plan ' });
    h.stream().onEvent({ type: 'delta', text: 'first.' });
    expect(live.textContent).toBe('Reading the plan first.still thinking…');
    // A tool: what she said was working talk; her reply starts again.
    h.stream().onEvent({ type: 'tool', name: 'Bash' });
    expect(live.textContent).toBe(`${PLANNER_NAME} is working… Bash`);
    h.stream().onEvent({ type: 'delta', text: 'Here is **my** answer.' });
    expect(live.querySelector('strong')?.textContent).toBe('my');
    // Her turn ends: the words stay until the conversation is read again.
    h.conversations.get(PLAN)!.push(msg(4, 'planner', 'Here is **my** answer.'));
    h.client.messages.mockClear();
    h.stream().onEvent({ type: 'turn', state: 'idle', partial: '' });
    expect(live.hidden).toBe(false);
    await h.settle();
    expect(h.client.messages).toHaveBeenCalledWith(PLAN, 3, expect.any(AbortSignal));
    expect(live.hidden).toBe(true);
    expect([...h.root.querySelectorAll('#plan-log .plan-msg--planner:not(#plan-live)')].at(-1)?.textContent).toBe('Here is my answer.');
    expect(h.text('#plan-turn')).toBe('ready');
  });

  it('reads the plan again on a plan event, and says she is queued while another plan has her', async () => {
    const h = harness();
    await h.view.start();
    h.client.view.mockClear();
    h.stream().onEvent({ type: 'plan' });
    await h.settle();
    expect(h.client.view).toHaveBeenCalledWith(PLAN, expect.any(AbortSignal));
    h.stream().onEvent({ type: 'turn', state: 'queued', partial: '' });
    expect(h.text('#plan-live')).toBe(`${PLANNER_NAME} answers as soon as she is free.`);
    expect(h.text('#plan-turn')).toBe('waiting her turn');
  });

  it('sends what the owner types, and keeps the words when sending fails', async () => {
    const h = harness();
    await h.view.start();
    const input = h.$<HTMLTextAreaElement>('#plan-input');
    input.value = '  We keep buying doubles  ';
    h.$<HTMLFormElement>('#plan-compose').requestSubmit();
    await h.settle();
    expect(h.client.say).toHaveBeenCalledWith(PLAN, 'We keep buying doubles');
    expect(input.value).toBe('');
    expect([...h.root.querySelectorAll('#plan-log .plan-msg--owner')].at(-1)?.textContent).toBe('We keep buying doubles');

    h.client.say.mockRejectedValueOnce(new PlanClientError('plan_archived', 'this plan is archived', 409));
    input.value = 'One more thing';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await h.settle();
    expect(input.value).toBe('One more thing');
    expect(h.text('.plan-talk__status')).toBe('Not sent: this plan is archived');
    // A non-JSON 502 is said in plain words, never its HTTP status.
    h.client.say.mockRejectedValueOnce(new PlanClientError('plan_failed', 'The request failed (502).', 502));
    h.$<HTMLFormElement>('#plan-compose').requestSubmit();
    await h.settle();
    expect(input.value).toBe('One more thing');
    expect(h.text('.plan-talk__status')).toBe('Not sent: GC had a problem. Try again.');
  });

  it('keeps what the owner typed while a message was being sent: the box is emptied only of what was sent', async () => {
    const h = harness();
    await h.view.start();
    const input = h.$<HTMLTextAreaElement>('#plan-input');
    const sendSlowly = async (typed: string, meanwhile: string): Promise<string> => {
      const slow = gate<Awaited<ReturnType<typeof h.client.say>>>();
      h.client.say.mockImplementationOnce(async (planId: string, text: string) => {
        const answer = await slow.promise;
        return { ...answer, message: { ...answer.message, planId, body: text } };
      });
      input.value = typed;
      h.$<HTMLFormElement>('#plan-compose').requestSubmit();
      await h.settle();
      input.value = meanwhile;
      slow.open({ message: msg(40 + h.client.say.mock.calls.length, 'owner', typed.trim()), turn: { state: 'thinking', partial: '' } });
      await h.settle();
      return input.value;
    };
    // Unchanged: emptied, as before.
    expect(await sendSlowly('Hello', 'Hello')).toBe('');
    // The owner kept typing after it: what they added stays.
    expect(await sendSlowly('We keep buying doubles ', 'We keep buying doubles and then some')).toBe('and then some');
    // They changed it: nothing of theirs is lost.
    expect(await sendSlowly('Milk twice', 'Bread twice')).toBe('Bread twice');
  });

  it('shows the owner\'s picture bubble from GC\'s copy and says plainly when it cannot be shown', async () => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test/media');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const h = harness();
    h.conversations.get(PLAN)!.push({
      ...msg(4, 'owner', 'Here it is.'),
      media: { kind: 'picture', mediaType: 'image/png', bytes: 1, name: 'shelf.png', width: null, height: null, addedBy: 'owner', at: 't' },
    });
    await h.view.start();
    await h.settle();
    const bubble = [...h.root.querySelectorAll<HTMLElement>('#plan-log .plan-msg--owner')].at(-1)!;
    const image = bubble.querySelector<HTMLImageElement>('.plan-msg__media img')!;
    expect([image.alt, image.getAttribute('src')]).toEqual(['The picture you sent: shelf.png', 'blob:test/media']);
    expect(h.client.mediaMessage).toHaveBeenCalledWith(PLAN, 4);
    image.dispatchEvent(new Event('error'));
    expect(bubble.querySelector('.plan-msg__media-gone')!.textContent).toBe('This picture could not be shown.');
  });

  it('leaves the Enter that confirms an input method\'s word to the input method', async () => {
    const h = harness();
    await h.view.start();
    const input = h.$<HTMLTextAreaElement>('#plan-input');
    input.value = 'half a wo';
    // Safari confirms with keyCode 229 and isComposing false; others set isComposing.
    const safari = new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true, cancelable: true });
    input.dispatchEvent(safari);
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }));
    await h.settle();
    expect(safari.defaultPrevented).toBe(false);
    expect(h.client.say).not.toHaveBeenCalled();
    expect(input.value).toBe('half a wo');
  });

  it('offers to ask again when messages are owed and she is idle, and reads again when nothing is owed', async () => {
    const h = harness();
    h.setOwed(2);
    await h.view.start();
    h.stream().onEvent({ type: 'turn', state: 'idle', partial: '' });
    expect(h.$('#plan-retry').hidden).toBe(false);
    expect(h.text('.plan-talk__retry-text')).toBe(`${PLANNER_NAME} has not answered your last 2 messages.`);
    h.$<HTMLButtonElement>('#plan-retry button').click();
    await h.settle();
    expect(h.client.retry).toHaveBeenCalledWith(PLAN);
    // While she works, no retry is offered.
    h.stream().onEvent({ type: 'turn', state: 'thinking', partial: '' });
    expect(h.$('#plan-retry').hidden).toBe(true);
    // Her turn ends without an answer: still owed, offered again.
    h.stream().onEvent({ type: 'turn', state: 'idle', partial: '' });
    await h.settle();
    expect(h.$('#plan-retry').hidden).toBe(false);
    // Another tab already asked: nothing is owed, so the page reads again.
    h.setOwed(0);
    h.client.retry.mockRejectedValueOnce(new PlanClientError('nothing_owed', 'nothing', 409));
    h.$<HTMLButtonElement>('#plan-retry button').click();
    await h.settle();
    expect(h.$('#plan-retry').hidden).toBe(true);
    expect(h.text('.plan-talk__status')).toBe('');
  });

  it('puts Gru\'s time marks under the bubbles and day or gap dividers in the log', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-19T15:00:00.000Z'));
    const h = harness();
    h.conversations.set(PLAN, [
      { ...msg(1, 'owner', 'First.'), createdAt: '2026-12-18T10:00:00.000Z' },
      { ...msg(2, 'planner', 'Second.'), createdAt: '2026-12-19T14:20:00.000Z' },
      { ...msg(3, 'planner', 'Third.'), createdAt: '2026-12-19T14:55:00.000Z' },
    ]);
    await h.view.start();
    const bubbles = [...h.root.querySelectorAll<HTMLElement>('#plan-log .plan-msg')];
    expect(bubbles).toHaveLength(3);
    // Every bubble has its own clock stamp right after it.
    expect(bubbles.every((bubble) => bubble.nextElementSibling?.classList.contains('msg-stamp') === true)).toBe(true);
    expect(bubbles[0]!.nextElementSibling?.classList.contains('msg-stamp--user')).toBe(true);
    expect(bubbles[1]!.nextElementSibling?.classList.contains('msg-stamp--gru')).toBe(true);
    // A divider where the day changes, and after a silence of more than 30 minutes.
    expect(h.root.querySelectorAll('#plan-log .chat-divider--day').length).toBe(2);
    expect(h.root.querySelectorAll('#plan-log .chat-divider--gap').length).toBe(1);
    // The newest reply says how long ago it was.
    const ago = [...h.root.querySelectorAll<HTMLElement>('#plan-log .msg-stamp__ago')].filter((node) => !node.hidden);
    expect(ago.map((node) => node.textContent)).toEqual([' · 5 min ago']);
  });

  it('gives Margo Gru\'s composer rules: desktop Enter sends, Shift+Enter is a newline, touch Enter is a newline, modifiers and repeat never send', async () => {
    const h = harness();
    await h.view.start();
    const input = h.$<HTMLTextAreaElement>('#plan-input');
    expect(input.getAttribute('enterkeyhint')).toBe('send');
    input.value = 'one line';
    const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    input.dispatchEvent(enter);
    await h.settle();
    expect(enter.defaultPrevented).toBe(true);
    expect(h.client.say).toHaveBeenCalledWith(PLAN, 'one line');
    h.client.say.mockClear();
    // Shift+Enter leaves the native newline alone.
    input.value = 'two';
    const shifted = new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true });
    input.dispatchEvent(shifted);
    await h.settle();
    expect(shifted.defaultPrevented).toBe(false);
    expect(h.client.say).not.toHaveBeenCalled();
    // Modifiers, repeat and IME confirmation never send.
    for (const event of [
      new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }),
      new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true }),
      new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true }),
      new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }),
    ]) {
      input.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
    }
    await h.settle();
    expect(h.client.say).not.toHaveBeenCalled();
    // A coarse pointer (touch) labels Enter as newline and never sends.
    vi.spyOn(window, 'matchMedia').mockImplementation((query: string) => ({
      matches: query === '(pointer: coarse)', media: query, addEventListener: () => {}, removeEventListener: () => {},
    }) as unknown as MediaQueryList);
    const touch = harness();
    await touch.view.start();
    const touchInput = touch.$<HTMLTextAreaElement>('#plan-input');
    expect(touchInput.getAttribute('enterkeyhint')).toBe('enter');
    touchInput.value = 'touch draft';
    const touchEnter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    touchInput.dispatchEvent(touchEnter);
    await touch.settle();
    expect(touchEnter.defaultPrevented).toBe(false);
    expect(touch.client.say).not.toHaveBeenCalled();
  });

  it('fails loud rather than guessing a fine pointer when the coarse query is missing', () => {
    const form = document.createElement('form');
    const input = document.createElement('textarea');
    expect(() => wireComposerBehavior({ form, input } as unknown as Parameters<typeof wireComposerBehavior>[0])).toThrow(ComposerBehaviorError);
    const original = window.matchMedia;
    Object.defineProperty(window, 'matchMedia', { configurable: true, value: undefined });
    try {
      expect(() => wireComposerBehavior({ form, input, coarse: undefined as never })).toThrow(ComposerBehaviorError);
      expect(() => coarsePointerQuery()).toThrow(ComposerBehaviorError);
    } finally {
      Object.defineProperty(window, 'matchMedia', { configurable: true, value: original });
    }
  });

  it('grows the composer with its content and collapses it when empty, as Gru\'s does', async () => {
    const h = harness();
    await h.view.start();
    const input = h.$<HTMLTextAreaElement>('#plan-input');
    expect(String(input.rows)).toBe('1');
    Object.defineProperty(input, 'scrollHeight', { configurable: true, value: 120 });
    Object.defineProperty(input, 'offsetHeight', { configurable: true, get: () => input.clientHeight + 8 });
    Object.defineProperty(input, 'clientHeight', { configurable: true, value: 40 });
    input.value = 'A few lines of text';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    expect(input.style.height).toBe('128px');
    input.value = '';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    expect(input.style.height).toBe('');
  });

  it('puts the pending attachment above the input, as Gru puts chips above its composer', async () => {
    const h = harness();
    await h.view.start();
    const pending = h.$('#plan-pending');
    const input = h.$('#plan-input');
    expect(pending.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(pending.nextElementSibling?.classList.contains('plan-talk__compose-row')).toBe(true);
  });

  it('follows new messages only while near the bottom, and ↓ Latest brings the reader back', async () => {
    const h = harness();
    await h.view.start();
    const log = h.$('.plan-talk__log');
    let scrollTop = 0;
    Object.defineProperty(log, 'clientHeight', { configurable: true, value: 100 });
    Object.defineProperty(log, 'scrollHeight', { configurable: true, value: 400 });
    Object.defineProperty(log, 'scrollTop', { configurable: true, get: () => scrollTop, set: (value: number) => { scrollTop = value; } });
    h.conversations.get(PLAN)!.push(msg(4, 'planner', 'New reply here.'));
    h.stream().onEvent({ type: 'plan' });
    await h.settle();
    // At the bottom it follows the new reply.
    expect(scrollTop).toBe(400);
    expect(h.$('.plan-talk__jump-row').hidden).toBe(true);
    // A reader scrolling up is left where they are: no yank.
    scrollTop = 350;
    log.dispatchEvent(new Event('scroll'));
    scrollTop = 100;
    log.dispatchEvent(new Event('scroll'));
    expect(h.$('.plan-talk__jump-row').hidden).toBe(false);
    h.conversations.get(PLAN)!.push(msg(5, 'planner', 'Another reply.'));
    h.stream().onEvent({ type: 'plan' });
    await h.settle();
    expect(scrollTop).toBe(100);
    expect(h.$('.plan-talk__jump-row').hidden).toBe(false);
    // ↓ Latest brings them back to the bottom and puts itself away.
    h.$<HTMLButtonElement>('.plan-talk__jump').click();
    expect(scrollTop).toBe(400);
    expect(h.$('.plan-talk__jump-row').hidden).toBe(true);
  });

  it('matches Gru\'s bubbles: short replies bright, long replies on the calm treatment', async () => {
    const h = harness();
    const long = 'This is a long reply that goes on for a while so it passes the line count. '.repeat(8);
    h.conversations.set(PLAN, [
      msg(1, 'owner', 'Mine.'),
      msg(2, 'planner', 'Short.'),
      msg(3, 'planner', long),
    ]);
    await h.view.start();
    const bubbles = [...h.root.querySelectorAll<HTMLElement>('#plan-log .plan-msg--planner')];
    expect(bubbles.map((bubble) => bubble.classList.contains('plan-msg--long'))).toEqual([false, true]);
  });

  it('hides Ask her again while the quiet window is armed and shows it when the turn fails with answers owed', async () => {
    const h = harness();
    h.setOwedAnswers(2);
    h.client.messages.mockResolvedValue({
      messages: [], turn: { state: 'idle', partial: '', answersWakeAt: '2026-12-15T12:01:30.000Z' }, owed: 0, owedAnswers: 2,
    });
    await h.view.start();
    expect(h.$('#plan-retry').hidden).toBe(false);
    expect(h.$('#plan-retry button').hidden).toBe(true);
    expect(h.text('.plan-talk__retry-text')).toBe(`${PLANNER_NAME} reads your answers when the deck is done, or in about a minute.`);
    // The window fires and the turn fails, leaving the answers owed: now Offer her again.
    h.stream().onEvent({ type: 'turn', state: 'idle', partial: '' });
    expect(h.$('#plan-retry').hidden).toBe(false);
    expect(h.$('#plan-retry button').hidden).toBe(false);
    expect(h.text('.plan-talk__retry-text')).toBe(`${PLANNER_NAME} has not drawn your last 2 answers into the plan yet.`);
  });

  it('shows the quiet line, not Ask her again, when the live stream\'s turn line arms the wake after a card answer', async () => {
    const h = harness();
    await h.view.start();
    // One of two cards answered: GC arms the 90 s wake and says so on the
    // stream, as the turn line it sends (read by the page's own parser).
    h.setOwedAnswers(1);
    const armed = parseStreamEvent('turn', JSON.stringify({ type: 'turn', state: 'idle', partial: '', answersWakeAt: '2026-12-15T12:01:30.000Z' }));
    h.stream().onEvent(armed!);
    h.stream().onEvent({ type: 'plan' });
    await h.settle();
    expect([h.$('#plan-retry').hidden, h.$('#plan-retry button').hidden, h.text('.plan-talk__retry-text')])
      .toEqual([false, true, `${PLANNER_NAME} reads your answers when the deck is done, or in about a minute.`]);
  });

  it('offers to ask again when unread answers are owed and no message waits', async () => {
    const h = harness();
    h.setOwedAnswers(1);
    await h.view.start();
    expect(h.$('#plan-retry').hidden).toBe(false);
    expect(h.text('.plan-talk__retry-text')).toBe(`${PLANNER_NAME} has not drawn your last answer into the plan yet.`);
    h.$<HTMLButtonElement>('#plan-retry button').click();
    await h.settle();
    expect(h.client.retry).toHaveBeenCalledWith(PLAN);
    // Both messages and answers owed: the line names both.
    const both = harness();
    both.setOwed(1);
    both.setOwedAnswers(2);
    await both.view.start();
    expect(both.text('.plan-talk__retry-text')).toBe(`${PLANNER_NAME} has not answered your last message or drawn your 2 answers into the plan yet.`);
  });

  it('opens the stream again after it drops and reads what it missed', async () => {
    const h = harness();
    await h.view.start();
    h.client.messages.mockClear();
    h.stream().end();
    await h.settle();
    expect(h.streams).toHaveLength(2);
    h.stream().onEvent({ type: 'turn', state: 'idle', partial: '' });
    await h.settle();
    expect(h.client.messages).toHaveBeenCalledWith(PLAN, 3, expect.any(AbortSignal));
    // Dropped twice in a row: the page says it is reconnecting.
    h.stream().fail(new PlanClientError('plan_unreachable', 'lost'));
    await h.settle();
    h.stream().fail(new PlanClientError('plan_unreachable', 'lost'));
    await h.settle();
    expect(h.text('.plan-room__notice')).toBe('Lost the live connection to GC. Reconnecting…');
    h.stream().onEvent({ type: 'turn', state: 'idle', partial: '' });
    expect(h.$('.plan-room__notice').hidden).toBe(true);
  });

  it('stops and sends the owner to pair again when the token is refused', async () => {
    const h = harness();
    await h.view.start();
    h.stream().fail(new PlanClientError('unauthorized', 'unauthorized', 401));
    await h.settle();
    expect(h.onUnauthorized).toHaveBeenCalledWith('This browser\'s pairing was refused. Pair it again in BUILD, then come back.');
    expect(h.streams).toHaveLength(1);
  });
});

describe('the conversation stays whole while the page and her turn race', () => {
  const REPLY = 'Here is my answer.';
  type Conversation = Awaited<ReturnType<PlanRoomClient['messages']>>;

  it('reads her reply recorded before the owner wrote, while the stream was down', async () => {
    const h = harness();
    await h.view.start();
    h.stream().fail(new PlanClientError('plan_unreachable', 'lost'));
    await h.settle();
    // While the stream is down she finishes; then the owner writes, and the
    // write's answer puts the owner's newer message on screen first.
    h.conversations.get(PLAN)!.push(msg(4, 'planner', REPLY));
    h.$<HTMLTextAreaElement>('#plan-input').value = 'And one more thing';
    h.$<HTMLFormElement>('#plan-compose').requestSubmit();
    await h.settle();
    h.client.messages.mockClear();
    h.stream().onEvent({ type: 'turn', state: 'thinking', partial: '' });
    await h.settle();
    expect(h.client.messages).toHaveBeenCalledWith(PLAN, 3, expect.any(AbortSignal));
    expect(h.said().slice(3)).toEqual([REPLY, 'And one more thing']);
  });

  it('reads her reply recorded before the owner wrote, while a slow read was out with the stream live', async () => {
    const h = harness();
    await h.view.start();
    h.stream().onEvent({ type: 'turn', state: 'thinking', partial: '' });
    h.stream().onEvent({ type: 'delta', text: REPLY });
    const slow = gate<Conversation>();
    h.client.messages.mockImplementationOnce(() => slow.promise);
    h.stream().onEvent({ type: 'plan' });
    await h.settle();
    h.conversations.get(PLAN)!.push(msg(4, 'planner', REPLY));
    h.stream().onEvent({ type: 'plan' });
    h.stream().onEvent({ type: 'turn', state: 'idle', partial: '' });
    h.$<HTMLTextAreaElement>('#plan-input').value = 'And one more thing';
    h.$<HTMLFormElement>('#plan-compose').requestSubmit();
    await h.settle();
    // The slow read answers from before her reply was recorded.
    slow.open({ messages: [], turn: { state: 'thinking', partial: '' }, owed: 1, owedAnswers: 0 });
    await h.settle();
    expect(h.said().slice(3)).toEqual([REPLY, 'And one more thing']);
    expect(h.$('#plan-live').hidden).toBe(true);
  });

  it('reads GC\'s notice of a failed turn recorded before the owner asked from the deck', async () => {
    const deck = deckDouble();
    const h = harness({ mountDeck: deck.mount });
    await h.view.start();
    h.answerQuestions();
    h.stream().onEvent({ type: 'turn', state: 'thinking', partial: '' });
    const slow = gate<Conversation>();
    h.client.messages.mockImplementationOnce(() => slow.promise);
    h.stream().onEvent({ type: 'plan' });
    h.conversations.get(PLAN)!.push(msg(4, 'notice', 'Margo stopped before she finished. Ask her again.'));
    h.stream().onEvent({ type: 'turn', state: 'idle', partial: '' });
    await deck.mounts[0]!.options.onAsk(deck.mounts[0]!.options.questions[0]!, 'What does it cost?');
    slow.open({ messages: [], turn: { state: 'thinking', partial: '' }, owed: 1, owedAnswers: 0 });
    await h.settle();
    expect(h.said().slice(3)).toEqual(['Margo stopped before she finished. Ask her again.', 'About: Question data-storage?What does it cost?']);
  });

  it('puts only new messages into the log, and keeps her streamed words out of it', async () => {
    const h = harness();
    await h.view.start();
    const log = h.$('#plan-log');
    expect(log.getAttribute('role')).toBe('log');
    // Her live words are not read out word by word: no live region holds them.
    expect(h.$('#plan-live').closest('[aria-live]')).toBeNull();
    const added: string[] = [];
    let removed = 0;
    new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          const bubble = node instanceof Element ? node.querySelector('.plan-msg') : null;
          if (bubble !== null) added.push(bubble.textContent ?? '');
        }
        removed += record.removedNodes.length;
      }
    }).observe(log, { childList: true, subtree: true, characterData: true });
    h.stream().onEvent({ type: 'turn', state: 'thinking', partial: '' });
    for (const word of ['Here ', 'is ', 'my ', 'answer.']) h.stream().onEvent({ type: 'delta', text: word });
    h.stream().onEvent({ type: 'plan' });
    await h.settle();
    expect(added).toEqual([]);
    h.conversations.get(PLAN)!.push(msg(4, 'planner', REPLY));
    h.stream().onEvent({ type: 'turn', state: 'idle', partial: '' });
    await h.settle();
    // The finished reply goes in once, and nothing already there is put in again.
    expect(added).toEqual([REPLY]);
    expect(removed).toBe(0);
  });

  it('shows her reply once at the end of her turn: the read that brings it ends the live bubble', async () => {
    const h = harness();
    await h.view.start();
    h.stream().onEvent({ type: 'turn', state: 'thinking', partial: '' });
    h.stream().onEvent({ type: 'delta', text: REPLY });
    // The backend's order: her reply is recorded, `plan` goes out, then the turn ends.
    h.conversations.get(PLAN)!.push(msg(4, 'planner', REPLY));
    const first = gate<Conversation>();
    const second = gate<Conversation>();
    h.client.messages.mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise);
    h.stream().onEvent({ type: 'plan' });
    h.stream().onEvent({ type: 'turn', state: 'idle', partial: '' });
    first.open({ messages: [msg(4, 'planner', REPLY)], turn: { state: 'idle', partial: '' }, owed: 0, owedAnswers: 0 });
    await h.settle();
    expect(h.said().filter((text) => text === REPLY)).toHaveLength(1);
    expect(h.$('#plan-live').hidden).toBe(true);
    second.open({ messages: [], turn: { state: 'idle', partial: '' }, owed: 0, owedAnswers: 0 });
  });

  it('keeps her words up through a read that began before her turn ended, and a stale read never brings the turn back', async () => {
    const h = harness();
    await h.view.start();
    h.stream().onEvent({ type: 'turn', state: 'thinking', partial: '' });
    h.stream().onEvent({ type: 'delta', text: 'Got it.' });
    // She writes the Blueprint mid-turn: a read starts while she thinks.
    const early = gate<Conversation>();
    const late = gate<Conversation>();
    h.client.messages.mockImplementationOnce(() => early.promise).mockImplementationOnce(() => late.promise);
    h.stream().onEvent({ type: 'plan' });
    // Her reply is recorded and her turn ends before that read answers.
    h.conversations.get(PLAN)!.push(msg(4, 'planner', 'Got it.'));
    h.stream().onEvent({ type: 'turn', state: 'idle', partial: '' });
    early.open({ messages: [], turn: { state: 'thinking', partial: 'Got' }, owed: 1, owedAnswers: 0 });
    await h.settle();
    // The stream said she is done: the older read does not say otherwise.
    expect(h.text('#plan-turn')).toBe('ready');
    // That read began before her reply: the bubble stays until a read has it.
    expect(h.$('#plan-live').hidden).toBe(false);
    expect(h.text('#plan-live')).toBe('Got it.');
    late.open({ messages: [msg(4, 'planner', 'Got it.')], turn: { state: 'idle', partial: '' }, owed: 0, owedAnswers: 0 });
    await h.settle();
    expect(h.$('#plan-live').hidden).toBe(true);
    expect(h.said().at(-1)).toBe('Got it.');
  });

  it('a write\'s answer older than the stream does not bring her turn back', async () => {
    const h = harness();
    await h.view.start();
    const slow = gate<Awaited<ReturnType<typeof h.client.say>>>();
    h.client.say.mockImplementationOnce(() => slow.promise);
    h.$<HTMLTextAreaElement>('#plan-input').value = 'Quick one';
    h.$<HTMLFormElement>('#plan-compose').requestSubmit();
    // Her whole turn streams by before the write answers.
    h.stream().onEvent({ type: 'turn', state: 'thinking', partial: '' });
    h.conversations.get(PLAN)!.push(msg(10, 'owner', 'Quick one'), msg(11, 'planner', 'Sure.'));
    h.stream().onEvent({ type: 'delta', text: 'Sure.' });
    h.stream().onEvent({ type: 'turn', state: 'idle', partial: '' });
    await h.settle();
    slow.open({ message: msg(10, 'owner', 'Quick one'), turn: { state: 'thinking' as const, partial: '' } });
    await h.settle();
    expect(h.text('#plan-turn')).toBe('ready');
    expect(h.$('#plan-live').hidden).toBe(true);
    expect(h.said().slice(3)).toEqual(['Quick one', 'Sure.']);
  });

  it('reads again when the read after her turn fails, so her bubble is never left up', async () => {
    const h = harness();
    await h.view.start();
    h.stream().onEvent({ type: 'turn', state: 'thinking', partial: '' });
    h.stream().onEvent({ type: 'delta', text: REPLY });
    h.conversations.get(PLAN)!.push(msg(4, 'planner', REPLY));
    h.client.messages.mockRejectedValueOnce(new PlanClientError('plan_unreachable', 'GC did not answer: offline'));
    h.client.messages.mockClear();
    h.stream().onEvent({ type: 'turn', state: 'idle', partial: '' });
    await h.settle();
    expect(h.client.messages).toHaveBeenCalledTimes(2);
    expect(h.$('#plan-live').hidden).toBe(true);
    expect(h.said().at(-1)).toBe(REPLY);
    expect(h.$('.plan-room__notice').hidden).toBe(true);
  });

  it('ends her bubble when a read brings GC\'s notice that her turn failed', async () => {
    const h = harness();
    await h.view.start();
    h.stream().onEvent({ type: 'turn', state: 'thinking', partial: '' });
    h.stream().onEvent({ type: 'delta', text: 'Half a reply' });
    // The backend's order on a failed turn: the notice is recorded, `plan` goes out, then the turn ends.
    const notice = msg(4, 'notice', 'Margo stopped before she finished. Ask her again.');
    h.conversations.get(PLAN)!.push(notice);
    const first = gate<Conversation>();
    const second = gate<Conversation>();
    h.client.messages.mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise);
    h.stream().onEvent({ type: 'plan' });
    h.stream().onEvent({ type: 'turn', state: 'idle', partial: '' });
    first.open({ messages: [notice], turn: { state: 'idle', partial: '' }, owed: 1, owedAnswers: 0 });
    await h.settle();
    expect(h.$('#plan-live').hidden).toBe(true);
    expect(h.said().at(-1)).toBe('Margo stopped before she finished. Ask her again.');
    second.open({ messages: [], turn: { state: 'idle', partial: '' }, owed: 1, owedAnswers: 0 });
  });

  it('keeps her bubble when a read brings only the owner\'s own message: her reply is not read yet', async () => {
    const h = harness();
    await h.view.start();
    h.stream().onEvent({ type: 'turn', state: 'thinking', partial: '' });
    h.stream().onEvent({ type: 'delta', text: REPLY });
    const first = gate<Conversation>();
    const second = gate<Conversation>();
    h.client.messages.mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise);
    h.stream().onEvent({ type: 'plan' });
    h.stream().onEvent({ type: 'turn', state: 'idle', partial: '' });
    // The read that began before her turn ended brings a message the owner sent from another tab.
    first.open({ messages: [msg(4, 'owner', 'From my phone')], turn: { state: 'idle', partial: '' }, owed: 1, owedAnswers: 0 });
    await h.settle();
    expect(h.$('#plan-live').hidden).toBe(false);
    expect(h.text('#plan-live')).toBe(REPLY);
    second.open({ messages: [msg(5, 'planner', REPLY)], turn: { state: 'idle', partial: '' }, owed: 0, owedAnswers: 0 });
    await h.settle();
    expect(h.$('#plan-live').hidden).toBe(true);
    expect(h.said().slice(3)).toEqual(['From my phone', REPLY]);
  });

  it('starts the waits over after a good read: the next failed read is tried after the first wait again', async () => {
    const h = harness({ reconnectDelaysMs: [0, 60_000] });
    await h.view.start();
    const offline = new PlanClientError('plan_unreachable', 'GC did not answer: offline');
    h.client.messages.mockRejectedValueOnce(offline);
    h.stream().onEvent({ type: 'plan' });
    await h.settle();
    expect(h.$('.plan-room__notice').hidden).toBe(true);
    h.client.messages.mockRejectedValueOnce(offline);
    h.stream().onEvent({ type: 'plan' });
    await h.settle();
    // Tried again after the first wait (0), not the second (60 s).
    expect(h.$('.plan-room__notice').hidden).toBe(true);
    h.view.stop();
  });

  it('says a failed read is tried again, and tries it after the next wait', async () => {
    const h = harness();
    await h.view.start();
    h.client.messages.mockRejectedValue(new PlanClientError('plan_unreachable', 'GC did not answer: offline'));
    h.stream().onEvent({ type: 'plan' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.text('.plan-room__notice')).toBe('The plan could not be read again. GC did not answer. Check the connection and try again. Trying again…');
    h.client.messages.mockReset();
    h.client.messages.mockResolvedValue({ messages: [], turn: { state: 'idle', partial: '' }, owed: 0, owedAnswers: 0 });
    await h.settle();
    expect(h.client.messages).toHaveBeenCalled();
    expect(h.$('.plan-room__notice').hidden).toBe(true);
  });
});

describe('a read that fails and a draw that fails are told apart', () => {
  const WAITS = [1_000, 2_000, 5_000, 10_000, 15_000] as const;
  const SHOWN = 'The plan could not be shown. This Blueprint has a part the page cannot draw. Reload the page, or tell Gru if it keeps happening.';
  /** Every read the page starts: the plan, its messages, the plan list and the build. */
  // A plan's read: the plan, its messages and its build (the plan list is
  // read only for the picker).
  const reads = (h: ReturnType<typeof harness>): number[] => [h.client.view, h.client.messages, h.client.build].map((read) => read.mock.calls.length);
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 6; i += 1) await vi.advanceTimersByTimeAsync(0);
  };
  /** A Blueprint stand-in that throws on every draw while `broken.now`. */
  const breakable = () => {
    const broken = { now: false };
    const sections = (mount: HTMLElement) => ({
      update: () => {
        if (broken.now) throw new Error('This Blueprint has a part the page cannot draw');
        mount.textContent = 'the sections';
      },
      dispose: () => undefined,
    });
    return { broken, parts: { sections } };
  };

  it('tries a failed read again after growing waits, 1 s, then 2 s, then 5 s, and a good read takes the notice down', async () => {
    vi.useFakeTimers();
    const h = harness({ reconnectDelaysMs: WAITS });
    await h.view.start();
    await flush();
    h.client.messages.mockRejectedValue(new PlanClientError('plan_unreachable', 'GC did not answer: offline'));
    h.stream().onEvent({ type: 'plan' });
    await flush();
    expect(h.text('.plan-room__notice')).toBe('The plan could not be read again. GC did not answer. Check the connection and try again. Trying again…');
    const first = h.client.messages.mock.calls.length;
    const tried = async (ms: number): Promise<number> => {
      await vi.advanceTimersByTimeAsync(ms);
      return h.client.messages.mock.calls.length - first;
    };
    expect([await tried(999), await tried(1)]).toEqual([0, 1]);
    expect([await tried(1_999), await tried(1)]).toEqual([1, 2]);
    expect([await tried(4_999), await tried(1)]).toEqual([2, 3]);
    h.client.messages.mockResolvedValue({ messages: [], turn: { state: 'idle', partial: '' }, owed: 0, owedAnswers: 0 });
    expect(await tried(10_000)).toBe(4);
    expect(h.$('.plan-room__notice').hidden).toBe(true);
    h.view.stop();
  });

  it('says a plan it read but could not draw could not be shown, never reads again for it, draws the rest, and draws again on the next read', async () => {
    vi.useFakeTimers();
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { broken, parts } = breakable();
    const h = harness({ blueprintParts: parts, reconnectDelaysMs: WAITS });
    await h.view.start();
    await flush();
    // The read brings a Blueprint this page cannot draw, and a new card.
    broken.now = true;
    const view = h.views.get(PLAN)!;
    h.views.set(PLAN, { ...view, questions: [...view.questions, card('new-card', 6)] });
    h.stream().onEvent({ type: 'plan' });
    await flush();
    const after = reads(h);
    // Well past every wait: a draw is not a read, so nothing is read again.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(reads(h)).toEqual(after);
    expect(h.text('.plan-room__notice')).toBe(SHOWN);
    expect(logged).toHaveBeenCalledWith('The Plan room could not draw the plan:', expect.objectContaining({ message: 'This Blueprint has a part the page cannot draw' }));
    // The rest of the page is drawn from that read.
    expect(h.$('.plan-doc__row--wait').dataset['count']).toBe('4');
    // The next ordinary read draws again; a draw that works takes the notice down.
    broken.now = false;
    h.stream().onEvent({ type: 'plan' });
    await flush();
    expect(reads(h)).toEqual(after.map((count) => count + 1));
    expect(h.$('.plan-room__notice').hidden).toBe(true);
    expect(h.text('#plan-doc-body')).toContain('the sections');
    h.view.stop();
  });

  it('says a chapter it could not open as her first version is read could not be shown, and never reads again for it', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const show = vi.spyOn(PlanChapters.prototype, 'show').mockImplementation(() => { throw new Error('This chapter cannot be opened'); });
    // A plan begun from nothing: no Blueprint yet, so no chapter opens.
    const h = harness({ path: OTHER, reconnectDelaysMs: WAITS });
    await h.view.start();
    await flush();
    expect(show).not.toHaveBeenCalled();
    // Her first version is read: its chapter opens, and cannot.
    const other = h.views.get(OTHER)!;
    h.views.set(OTHER, { ...other, plan: { ...other.plan, blueprintRevision: 1 }, blueprint: { planId: OTHER, revision: 1, createdAt: 't', format: 1, body: '# Invoice export' } });
    h.stream().onEvent({ type: 'plan' });
    await flush();
    expect(show).toHaveBeenCalledTimes(1);
    const after = reads(h);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(reads(h)).toEqual(after);
    expect(h.text('.plan-room__notice')).toBe('The plan could not be shown. This chapter cannot be opened. Reload the page, or tell Gru if it keeps happening.');
    // The next read draws again, and a draw that works takes the notice down.
    show.mockRestore();
    h.stream().onEvent({ type: 'plan' });
    await flush();
    expect(h.$('.plan-room__notice').hidden).toBe(true);
    h.view.stop();
  });

  it('opens a plan whose chapter it cannot open: says it could not be shown and still listens for it', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(PlanChapters.prototype, 'show').mockImplementation(() => { throw new Error('This chapter cannot be opened'); });
    const h = harness({ reconnectDelaysMs: WAITS });
    await h.view.start();
    await flush();
    expect(h.text('.plan-room__notice')).toBe('The plan could not be shown. This chapter cannot be opened. Reload the page, or tell Gru if it keeps happening.');
    expect(h.streams).toHaveLength(1);
    const after = reads(h);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(reads(h)).toEqual(after);
    h.view.stop();
  });

  it('opens a plan it cannot draw: says it could not be shown, still listens for it, never reads again for it, and draws on the next read', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { broken, parts } = breakable();
    broken.now = true;
    const h = harness({ blueprintParts: parts, reconnectDelaysMs: WAITS });
    await h.view.start();
    await flush();
    expect(h.text('.plan-room__notice')).toBe(SHOWN);
    expect(h.streams).toHaveLength(1);
    const after = reads(h);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(reads(h)).toEqual(after);
    broken.now = false;
    h.stream().onEvent({ type: 'plan' });
    await flush();
    expect(h.$('.plan-room__notice').hidden).toBe(true);
    expect(h.text('#plan-doc-body')).toContain('the sections');
    h.view.stop();
  });
});

describe('a read stuck past a few seconds is overtaken by the next one', () => {
  const REPLY = 'Here is my answer.';
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 6; i += 1) await vi.advanceTimersByTimeAsync(0);
  };
  /** A plan read that hangs until it is let go, as a held GC request does. */
  const hangs = (h: ReturnType<typeof harness>): { signal: () => AbortSignal | undefined } => {
    let seen: AbortSignal | undefined;
    h.client.view.mockImplementationOnce((_planId: string, cancel?: AbortSignal) => {
      seen = cancel;
      return new Promise<PlanViewJson>((_resolve, reject) => {
        cancel?.addEventListener('abort', () => reject(new PlanClientError('read_cancelled', 'let go')), { once: true });
      });
    });
    return { signal: () => seen };
  };
  const open = async () => {
    vi.useFakeTimers();
    const h = harness({ reconnectDelaysMs: [1_000, 2_000, 5_000], stuckReadMs: STUCK_READ_MS });
    await h.view.start();
    await flush();
    return h;
  };

  it('starts the read asked for after the limit at once, lets the stuck one go without a notice, and lets only one go for many asks', async () => {
    const h = await open();
    const stuck = hangs(h);
    h.stream().onEvent({ type: 'plan' });
    await flush();
    await vi.advanceTimersByTimeAsync(STUCK_READ_MS);
    // Her reply is recorded; three plan events ask for reads after the limit.
    h.conversations.get(PLAN)!.push(msg(4, 'planner', REPLY));
    const views = h.client.view.mock.calls.length;
    h.stream().onEvent({ type: 'plan' });
    h.stream().onEvent({ type: 'plan' });
    h.stream().onEvent({ type: 'plan' });
    await flush();
    expect(h.said().at(-1)).toBe(REPLY);
    expect(stuck.signal()?.aborted).toBe(true);
    // One read took its place, not one per ask.
    expect(h.client.view.mock.calls.length).toBe(views + 1);
    // Being let go is not a failure: no notice, and nothing is read again for it.
    expect(h.$('.plan-room__notice').hidden).toBe(true);
    const after = h.client.view.mock.calls.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.client.view.mock.calls.length).toBe(after);
    h.view.stop();
  });

  it('paints a read asked for while one hangs within the limit plus a tick, not after the 30 s timeout', async () => {
    const h = await open();
    hangs(h);
    h.stream().onEvent({ type: 'plan' });
    await flush();
    h.conversations.get(PLAN)!.push(msg(4, 'planner', REPLY));
    h.stream().onEvent({ type: 'plan' });
    await vi.advanceTimersByTimeAsync(STUCK_READ_MS - 1);
    expect(h.said().at(-1)).not.toBe(REPLY);
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(h.said().at(-1)).toBe(REPLY);
    expect(h.$('.plan-room__notice').hidden).toBe(true);
    h.view.stop();
  });

  it('never paints the stuck read\'s late answer over the newer one, and shows each message once', async () => {
    const h = await open();
    // A stand-in that ignores the abort and answers late, with an older plan.
    const late = gate<PlanViewJson>();
    h.client.view.mockImplementationOnce(() => late.promise);
    h.conversations.get(PLAN)!.push(msg(4, 'planner', REPLY));
    h.stream().onEvent({ type: 'plan' });
    await flush();
    await vi.advanceTimersByTimeAsync(STUCK_READ_MS);
    h.conversations.get(PLAN)!.push(msg(5, 'owner', 'Thanks'));
    const view = h.views.get(PLAN)!;
    h.views.set(PLAN, { ...view, plan: { ...view.plan, name: 'Pantry Pal 2' } });
    h.stream().onEvent({ type: 'plan' });
    await flush();
    // The newer read asked for what came after the last message read: the
    // stuck read never moved the cursor.
    expect(h.client.messages.mock.calls.at(-1)?.[1]).toBe(3);
    expect(h.text('#plan-scope')).toContain('Pantry Pal 2');
    late.open(view);
    await flush();
    expect(h.text('#plan-scope')).toContain('Pantry Pal 2');
    expect(h.said().slice(3)).toEqual([REPLY, 'Thanks']);
    h.view.stop();
  });

  /** Every plan read answers after `ms`, or is let go; `letGo` has when each was. */
  const slowLink = (h: ReturnType<typeof harness>, ms: number): { readonly answered: () => number; readonly letGo: number[] } => {
    let answered = 0;
    const letGo: number[] = [];
    h.client.view.mockImplementation((planId: string, cancel?: AbortSignal) => new Promise<PlanViewJson>((resolve, reject) => {
      const answer = setTimeout(() => {
        answered += 1;
        resolve(h.views.get(planId)!);
      }, ms);
      cancel?.addEventListener('abort', () => {
        clearTimeout(answer);
        letGo.push(Date.now());
        reject(new PlanClientError('read_cancelled', 'let go'));
      }, { once: true });
    }));
    return { answered: () => answered, letGo };
  };
  /** A read asked for every 2 s, as her turn's plan events come, until `untilMs` from now. */
  const askEvery2s = async (h: ReturnType<typeof harness>, untilMs: number): Promise<void> => {
    for (let at = 2_000; at <= untilMs; at += 2_000) {
      await vi.advanceTimersByTimeAsync(2_000);
      h.stream().onEvent({ type: 'plan' });
    }
  };

  it('still paints on a link where every read takes 6 s while reads are asked for every 2 s', async () => {
    const h = await open();
    const link = slowLink(h, 6_000);
    const start = Date.now();
    h.conversations.get(PLAN)!.push(msg(4, 'planner', REPLY));
    h.stream().onEvent({ type: 'plan' });
    // Let go at 4 s; the next one may run 8 s, and answers at 10 s.
    await askEvery2s(h, 10_000);
    await flush();
    expect(h.said().at(-1)).toBe(REPLY);
    expect(link.letGo.map((at) => at - start)).toEqual([4_000]);
    // A read that answered sets the limit back to 4 s; through 40 s the page keeps painting.
    await askEvery2s(h, 30_000);
    expect(link.answered()).toBeGreaterThanOrEqual(3);
    h.view.stop();
  });

  it('doubles the limit after each read let go in a row, 4, 8 then 16 s, then lets the read run to its answer and starts again at 4 s', async () => {
    const h = await open();
    const link = slowLink(h, 20_000);
    const start = Date.now();
    h.stream().onEvent({ type: 'plan' });
    await askEvery2s(h, 52_000);
    await flush();
    // Let go at 4, 4+8 and 12+16 s; the fourth, started at 28 s, answers at 48 s; the next is let go 4 s after it began.
    expect(link.letGo.map((at) => at - start)).toEqual([4_000, 12_000, 28_000, 52_000]);
    expect(link.answered()).toBe(1);
    h.view.stop();
  });

  it('never overtakes a read that ends inside the limit: the one asked for meanwhile runs after it', async () => {
    const h = await open();
    const slow = gate<PlanViewJson>();
    let seen: AbortSignal | undefined;
    h.client.view.mockImplementationOnce((_planId: string, cancel?: AbortSignal) => {
      seen = cancel;
      return slow.promise;
    });
    const views = h.client.view.mock.calls.length;
    h.stream().onEvent({ type: 'plan' });
    await flush();
    h.stream().onEvent({ type: 'plan' });
    await vi.advanceTimersByTimeAsync(STUCK_READ_MS - 1);
    expect(h.client.view.mock.calls.length).toBe(views + 1);
    slow.open(h.views.get(PLAN)!);
    await flush();
    expect(seen?.aborted ?? false).toBe(false);
    expect(h.client.view.mock.calls.length).toBe(views + 2);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.client.view.mock.calls.length).toBe(views + 2);
    h.view.stop();
  });
});

describe('the page follows the plan shown, and only it', () => {
  it('follows Back and Forward between plans', async () => {
    const h = harness();
    await h.view.start();
    const onPop = h.router.listen.mock.calls[0]![0] as () => void;
    const first = h.stream();
    h.setPath(OTHER);
    onPop();
    await h.settle();
    expect(h.view.shownPlanId).toBe(OTHER);
    expect(first.signal.aborted).toBe(true);
    expect(h.text('#plan-scope')).toContain('about Invoice export only');
    h.setPath(PLAN);
    onPop();
    await h.settle();
    expect(h.view.shownPlanId).toBe(PLAN);
    expect(h.text('#plan-scope')).toContain('about Pantry Pal only');
  });

  it('never paints a plan the owner switched away from: a slow first read, a slow read again, an old stream', async () => {
    const h = harness();
    await h.view.start();
    const pantryStream = h.stream();
    // A read again of Pantry Pal is out when the owner switches.
    const again = gate<PlanViewJson>();
    h.client.view.mockImplementationOnce(() => again.promise);
    pantryStream.onEvent({ type: 'plan' });
    await h.view.show(OTHER);
    again.open(h.views.get(PLAN)!);
    await h.settle();
    expect(h.text('#plan-scope')).toContain('about Invoice export only');
    expect(h.text('#plan-doc-body')).toContain('No Blueprint yet.');
    expect(h.said()).toEqual([]);
    // Pantry Pal's old stream still says something: it is not this plan's.
    pantryStream.onEvent({ type: 'turn', state: 'thinking', partial: 'Pantry words' });
    expect(h.text('#plan-turn')).toBe('ready');
    expect(h.$('#plan-live').hidden).toBe(true);
    // A slow first read of Pantry Pal, then a quick switch back to Invoice export.
    const slow = gate<PlanViewJson>();
    h.client.view.mockImplementationOnce(() => slow.promise);
    const opening = h.view.show(PLAN);
    await h.view.show(OTHER);
    slow.open(h.views.get(PLAN)!);
    await opening;
    expect(h.view.shownPlanId).toBe(OTHER);
    expect(h.text('#plan-scope')).toContain('about Invoice export only');
    expect(h.streams.at(-1)!.planId).toBe(OTHER);
    expect(h.streams.filter((stream) => !stream.signal.aborted)).toHaveLength(1);
  });

  it('never lets a slow first read of a plan paint over a newer read of it', async () => {
    const h = harness();
    await h.view.start();
    // A read of Pantry Pal is out, and a second `plan` event folds into it.
    const pantry = gate<PlanViewJson>();
    h.client.view.mockImplementationOnce(() => pantry.promise);
    h.stream().onEvent({ type: 'plan' });
    h.stream().onEvent({ type: 'plan' });
    // The owner switches to Invoice export; its first read is slow.
    const invoice = h.views.get(OTHER)!;
    const slow = gate<PlanViewJson>();
    h.client.view.mockImplementationOnce(() => slow.promise);
    const opening = h.view.show(OTHER);
    // Margo asks a card on Invoice export; the folded read reads it.
    h.views.set(OTHER, { ...invoice, questions: [card('first', 1, { planId: OTHER })] });
    pantry.open(h.views.get(PLAN)!);
    await h.settle();
    expect(h.$('.plan-doc__row--wait').dataset['count']).toBe('1');
    // The tab wakes meanwhile: that opens Invoice export's stream.
    h.view.wake();
    expect(h.streams.filter((stream) => !stream.signal.aborted).map((stream) => stream.planId)).toEqual([OTHER]);
    // The slow first read lands, older than that read: it is dropped, and
    // it opens no second stream.
    slow.open(invoice);
    await opening;
    await h.settle();
    expect(h.$('.plan-doc__row--wait').dataset['count']).toBe('1');
    const live = h.streams.filter((stream) => !stream.signal.aborted);
    expect(live.map((stream) => stream.planId)).toEqual([OTHER]);
    // So her words show once.
    for (const stream of h.streams) {
      stream.onEvent({ type: 'turn', state: 'thinking', partial: '' });
      stream.onEvent({ type: 'delta', text: 'Hi.' });
    }
    expect(h.$('#plan-live').textContent).toBe('Hi.still thinking…');
  });

  it('a failed first read leaves the plan a later read painted on screen, and opens its stream', async () => {
    const h = harness({ reconnectDelaysMs: [60_000] });
    await h.view.start();
    // A read of Pantry Pal is out, and a second `plan` event folds into it.
    const pantry = gate<PlanViewJson>();
    h.client.view.mockImplementationOnce(() => pantry.promise);
    h.stream().onEvent({ type: 'plan' });
    h.stream().onEvent({ type: 'plan' });
    // The owner switches to Invoice export; its first read is slow.
    const invoice = h.views.get(OTHER)!;
    const slow = gate<PlanViewJson>();
    h.client.view.mockImplementationOnce(() => slow.promise);
    const opening = h.view.show(OTHER);
    // The folded read reads Invoice export and paints it.
    pantry.open(h.views.get(PLAN)!);
    await h.settle();
    expect(h.text('#plan-scope')).toContain('about Invoice export only');
    // Then the first read fails: what the later read painted stays.
    slow.fail(new PlanClientError('plan_unreachable', 'GC did not answer: offline'));
    await opening;
    await h.settle();
    expect(h.$('.plan-room__panes').hidden).toBe(false);
    expect(h.$('.plan-room__notice').hidden).toBe(true);
    const live = h.streams.filter((stream) => !stream.signal.aborted);
    expect(live.map((stream) => stream.planId)).toEqual([OTHER]);
    // Her card on it comes by that stream.
    h.views.set(OTHER, { ...invoice, questions: [card('first', 1, { planId: OTHER })] });
    live[0]!.onEvent({ type: 'plan' });
    await h.settle();
    expect(h.$('.plan-doc__row--wait').dataset['count']).toBe('1');
  });

  it('a first read tried again paints the plan even when an older read painted it first', async () => {
    const h = harness({ reconnectDelaysMs: [60_000] });
    await h.view.start();
    const pantry = gate<PlanViewJson>();
    h.client.view.mockImplementationOnce(() => pantry.promise);
    h.stream().onEvent({ type: 'plan' });
    h.stream().onEvent({ type: 'plan' });
    // Invoice export's first read fails at once; the wait is long.
    h.client.view.mockRejectedValueOnce(new PlanClientError('plan_unreachable', 'GC did not answer: offline'));
    await h.view.show(OTHER);
    expect(h.text('.plan-room__notice')).toBe('The plan could not be read. GC did not answer. Check the connection and try again. Trying again…');
    // The folded read, begun after that one, paints Invoice export.
    pantry.open(h.views.get(PLAN)!);
    await h.settle();
    expect(h.$('.plan-doc__row--wait').dataset['count']).toBe('0');
    // Margo asks a card while no stream is open; the tab wakes, and the
    // first read, tried again now, is the newest: it paints the card.
    const invoice = h.views.get(OTHER)!;
    h.views.set(OTHER, { ...invoice, questions: [card('first', 1, { planId: OTHER })] });
    h.view.wake();
    await h.settle();
    expect(h.$('.plan-doc__row--wait').dataset['count']).toBe('1');
    expect(h.$('.plan-room__panes').hidden).toBe(false);
    expect(h.streams.filter((stream) => !stream.signal.aborted).map((stream) => stream.planId)).toEqual([OTHER]);
  });

  it('drops a read older than the first read tried again whole: what she owes and her turn stay as the newer read left them', async () => {
    const h = harness({ reconnectDelaysMs: [60_000] });
    await h.view.start();
    // A read of Pantry Pal is out, and a second `plan` event folds into it.
    const pantry = gate<PlanViewJson>();
    h.client.view.mockImplementationOnce(() => pantry.promise);
    h.stream().onEvent({ type: 'plan' });
    h.stream().onEvent({ type: 'plan' });
    // Invoice export's first read fails at once; the wait is long.
    h.client.view.mockRejectedValueOnce(new PlanClientError('plan_unreachable', 'GC did not answer: offline'));
    await h.view.show(OTHER);
    // The owner's message waits for Margo when the folded read of Invoice
    // export starts, and that read is slow.
    h.conversations.get(OTHER)!.push({ ...msg(10, 'owner', 'Can it export to CSV?'), planId: OTHER });
    h.setOwed(1);
    const folded = gate<PlanViewJson>();
    h.client.view.mockImplementationOnce(() => folded.promise);
    pantry.open(h.views.get(PLAN)!);
    await h.settle();
    // Margo answers; the tab wakes, and the first read, tried again now,
    // paints her reply with nothing owed.
    h.conversations.get(OTHER)!.push({ ...msg(11, 'planner', 'Yes, as a CSV file.'), planId: OTHER });
    h.setOwed(0);
    h.view.wake();
    await h.settle();
    expect(h.said()).toEqual(['Can it export to CSV?', 'Yes, as a CSV file.']);
    expect(h.$('#plan-retry').hidden).toBe(true);
    // The folded read lands, older than that read: nothing of it is used.
    folded.open(h.views.get(OTHER)!);
    await h.settle();
    expect(h.$('#plan-retry').hidden).toBe(true);
    expect(h.said()).toEqual(['Can it export to CSV?', 'Yes, as a CSV file.']);
  });

  it('tries a failed first read of the plan again after the wait, and at once when the tab wakes', async () => {
    const offline = new PlanClientError('plan_unreachable', 'GC did not answer: offline');
    const waited = harness();
    waited.client.view.mockRejectedValueOnce(offline);
    await waited.view.start();
    expect(waited.text('.plan-room__notice')).toBe('The plan could not be read. GC did not answer. Check the connection and try again. Trying again…');
    expect(waited.$('.plan-room__panes').hidden).toBe(true);
    await waited.settle();
    expect(waited.$('.plan-room__panes').hidden).toBe(false);
    expect(waited.$('.plan-room__notice').hidden).toBe(true);
    expect(waited.streams).toHaveLength(1);
    waited.view.stop();
    document.body.replaceChildren();

    const woken = harness({ reconnectDelaysMs: [60_000] });
    woken.client.view.mockRejectedValueOnce(offline);
    await woken.view.start();
    const win = new EventTarget();
    woken.view.wakeOn(Object.assign(new EventTarget(), { visibilityState: 'visible' as DocumentVisibilityState }), win);
    win.dispatchEvent(new Event('online'));
    await woken.settle();
    expect(woken.$('.plan-room__panes').hidden).toBe(false);
    expect(woken.$('.plan-room__notice').hidden).toBe(true);
    expect(woken.streams).toHaveLength(1);
    woken.view.stop();
  });

  it('tries a failed read of the plan list again after the wait, and at once when the tab wakes', async () => {
    const offline = new PlanClientError('plan_unreachable', 'GC did not answer: offline');
    const waited = harness();
    waited.client.list.mockRejectedValueOnce(offline);
    await waited.view.start();
    expect(waited.text('.plan-room__notice')).toBe('The plans could not be read. GC did not answer. Check the connection and try again. Trying again…');
    await waited.settle();
    expect(waited.view.shownPlanId).toBe(PLAN);
    expect(waited.$('.plan-room__panes').hidden).toBe(false);
    expect(waited.$('.plan-room__notice').hidden).toBe(true);
    waited.view.stop();
    document.body.replaceChildren();

    const woken = harness({ reconnectDelaysMs: [60_000] });
    woken.client.list.mockRejectedValueOnce(offline);
    await woken.view.start();
    const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' as DocumentVisibilityState });
    woken.view.wakeOn(doc, new EventTarget());
    doc.dispatchEvent(new Event('visibilitychange'));
    await woken.settle();
    expect(woken.view.shownPlanId).toBe(PLAN);
    expect(woken.$('.plan-room__panes').hidden).toBe(false);
    expect(woken.$('.plan-room__notice').hidden).toBe(true);
    woken.view.stop();
    document.body.replaceChildren();

    // Read again, there are no plans yet: the line goes, the form is up.
    const none = harness({ path: null });
    none.client.list.mockRejectedValueOnce(offline).mockResolvedValueOnce([]);
    await none.view.start();
    expect(none.text('.plan-room__notice')).toBe('The plans could not be read. GC did not answer. Check the connection and try again. Trying again…');
    await none.settle();
    expect(none.$('.plan-room__notice').hidden).toBe(true);
    expect(none.$('#plan-new-form').hidden).toBe(false);
    none.view.stop();
  });

  it('drops a live connection that has said nothing for 60 s, cut without a word, and connects again', async () => {
    vi.useFakeTimers();
    try {
      const streams: { cancelled: boolean }[] = [];
      const json = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
      const fetchImpl = (async (input: RequestInfo | URL) => {
        const path = new URL(String(input)).pathname;
        if (path.endsWith('/stream')) {
          const entry = { cancelled: false };
          streams.push(entry);
          // Open, and silent: no event and no keep-alive ever comes.
          return new Response(new ReadableStream<Uint8Array>({ cancel() { entry.cancelled = true; } }), { status: 200 });
        }
        if (path.endsWith('/messages')) return json({ messages: [], turn: { state: 'idle', partial: '' }, owed: 0, owedAnswers: 0 });
        if (path === '/api/plans') return json({ plans: [summary(PLAN, 'Pantry Pal')] });
        return json({ plan: summary(PLAN, 'Pantry Pal'), blueprint: null, questions: [], marks: [], notes: [], unreadableNotes: 0, helpers: [], unreadableHelpers: 0, research: [], unreadableResearch: 0, researchSearch: true });
      }) as typeof fetch;
      const root = document.createElement('div');
      const pickerRoot = document.createElement('div');
      document.body.append(pickerRoot, root);
      const view = new PlanRoomView({
        root,
        pickerRoot,
        client: new PlanClient({ token: 'tok', host: 'gc.local:7777', fetch: fetchImpl }),
        router: { current: () => PLAN, go: () => undefined, all: () => false, goAll: () => undefined, listen: () => undefined },
        storage: { getItem: () => null, setItem: () => undefined },
        mountDeck: deckDouble().mount,
        onUnauthorized: () => undefined,
        reconnectDelaysMs: [1_000],
      });
      await view.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(streams).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(PLAN_STREAM_QUIET_MS - 1);
      expect(streams[0]!.cancelled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(streams[0]!.cancelled).toBe(true);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(streams).toHaveLength(2);
      view.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('wakes when the tab is shown again or the network comes back: a new stream, and a read of what was missed', async () => {
    const h = harness();
    await h.view.start();
    const doc = Object.assign(new EventTarget(), { visibilityState: 'hidden' as DocumentVisibilityState });
    const win = new EventTarget();
    h.view.wakeOn(doc, win);
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(h.streams).toHaveLength(1);
    doc.visibilityState = 'visible';
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(h.streams).toHaveLength(2);
    expect(h.streams[0]!.signal.aborted).toBe(true);
    // The woken stream's first word reads what was missed while asleep.
    h.conversations.get(PLAN)!.push(msg(4, 'planner', 'Done while you slept.'));
    h.client.messages.mockClear();
    h.stream().onEvent({ type: 'turn', state: 'idle', partial: '' });
    await h.settle();
    expect(h.client.messages).toHaveBeenCalledWith(PLAN, 3, expect.any(AbortSignal));
    expect(h.said().at(-1)).toBe('Done while you slept.');
    win.dispatchEvent(new Event('online'));
    expect(h.streams).toHaveLength(3);
    expect(h.streams[1]!.signal.aborted).toBe(true);
  });
});

describe('the deck on the Plan room page', () => {
  const ALL_KEYS = ['data-storage', 'sign-in', 'parked-one', 'done', 'gone'];

  it('mounts the deck with every card of the plan, whatever its status, and the plan name', async () => {
    const deck = deckDouble();
    const h = harness({ mountDeck: deck.mount });
    await h.view.start();
    // FOR YOU's "Answer the questions" puts it up (owner ruling 2026-12-19,
    // option A: no Answer the deck in the header any more).
    h.forYou();
    const button = h.fyRow('questions')!.querySelector<HTMLButtonElement>('.plan-fy__act')!;
    expect(button.getAttribute('aria-label')).toBe('Answer the questions');
    button.click();
    expect(deck.mounts).toHaveLength(1);
    const { options, root } = deck.mounts[0]!;
    expect(options.planName).toBe('Pantry Pal');
    // The deck picks what it shows; a card left out would read as taken back.
    expect(options.questions.map((question) => question.key)).toEqual(ALL_KEYS);
    expect(h.$('#plan-deck-layer').hidden).toBe(false);
    expect(h.$('#plan-deck-layer').contains(root)).toBe(true);
    expect(document.body.classList.contains('plan-deck-open')).toBe(true);
    // A second click does not mount a second deck.
    button.click();
    expect(deck.mounts).toHaveLength(1);
    options.onClose();
    expect(deck.destroy).toHaveBeenCalledTimes(1);
    expect(h.$('#plan-deck-layer').hidden).toBe(true);
    expect(document.body.classList.contains('plan-deck-open')).toBe(false);
  });

  it('records an answer with the wording the owner saw, then reads the plan again and updates the deck', async () => {
    const deck = deckDouble();
    const h = harness({ mountDeck: deck.mount });
    await h.view.start();
    h.answerQuestions();
    const { options } = deck.mounts[0]!;
    const question = options.questions[0]!;
    await options.onAnswer(question, { kind: 'option', optionId: 'shared' }, 'only if cheap');
    expect(h.client.answer).toHaveBeenCalledWith(PLAN, 'data-storage', { answer: { kind: 'option', optionId: 'shared' }, note: 'only if cheap', cardRevision: 1 });
    // The answered card stays in the deck's list, answered: Change on the
    // end screen works from it.
    const updated = deck.update.mock.lastCall![0] as readonly PlanQuestionJson[];
    expect(updated.map((entry) => entry.key)).toEqual(ALL_KEYS);
    expect(updated[0]).toMatchObject({ key: 'data-storage', status: 'answered', answer: { kind: 'option', optionId: 'shared' } });
    expect([...h.root.querySelectorAll<HTMLElement>('#plan-decided .plan-q')].map((row) => row.dataset['key'])).toEqual(['data-storage', 'done']);
  });

  it('rejects a refused answer with the API code after reading the card as it is now', async () => {
    const deck = deckDouble();
    const h = harness({ mountDeck: deck.mount });
    await h.view.start();
    h.answerQuestions();
    const { options } = deck.mounts[0]!;
    h.client.answer.mockRejectedValueOnce(new PlanClientError('question_changed', 'the card was reworded', 409));
    const view = h.views.get(PLAN)!;
    h.views.set(PLAN, { ...view, questions: view.questions.map((entry) => entry.key === 'data-storage' ? { ...entry, cardRevision: 2 } : entry) });
    deck.update.mockClear();
    const error = await options.onAnswer(options.questions[0]!, { kind: 'your-call' }, null).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ code: 'question_changed' });
    expect(deck.update).toHaveBeenCalledWith(expect.arrayContaining([expect.objectContaining({ key: 'data-storage', cardRevision: 2 })]), false);
  });

  it('parks a card and asks about one in the plan conversation', async () => {
    const deck = deckDouble();
    const h = harness({ mountDeck: deck.mount });
    await h.view.start();
    h.answerQuestions();
    const { options } = deck.mounts[0]!;
    await options.onPark(options.questions[1]!);
    expect(h.client.park).toHaveBeenCalledWith(PLAN, 'sign-in');
    await options.onAsk(options.questions[0]!, 'What does the server cost?');
    expect(h.client.say).toHaveBeenCalledWith(PLAN, 'What does the server cost?', 'data-storage');
    const asked = [...h.root.querySelectorAll('#plan-log .plan-msg--owner')].at(-1)!;
    expect(asked.textContent).toBe('About: Question data-storage?What does the server cost?');
  });

  it('gives the Blueprint\'s parts the shown revision and the owner\'s actions: keep and star read the plan again with no turn, writing about a part starts one', async () => {
    const drawn: BlueprintView[] = [];
    const sections = vi.fn((mount: HTMLElement) => {
      const line = Object.assign(document.createElement('p'), { className: 'part' });
      mount.append(line);
      return {
        update: (view: BlueprintView) => {
          drawn.push(view);
          line.textContent = `revision ${view.blueprint.revision}, ${view.marks.length} marks`;
        },
        dispose: vi.fn(),
      };
    });
    const flow = vi.fn();
    const h = harness({ blueprintParts: { sections, flow } });
    await h.view.start();
    // A Markdown revision has no flow to draw: the flow mount stays empty and hidden.
    expect([h.text('#plan-sections'), h.$('#plan-flow').hidden, flow.mock.calls.length]).toEqual(['revision 3, 0 marks', true, 0]);
    const { actions } = drawn.at(-1)!;
    let reads = h.client.view.mock.calls.length;
    await actions.keep('speed', 3);
    expect(h.client.keep).toHaveBeenCalledWith(PLAN, 'speed', 3);
    expect(h.client.view.mock.calls.length).toBe(reads + 1);
    expect(h.root.querySelectorAll('#plan-sections .part')).toHaveLength(1);
    expect(h.text('#plan-sections')).toBe('revision 3, 1 marks');
    // Starring reads the plan again too, and the part shows the star, then its going.
    reads = h.client.view.mock.calls.length;
    await actions.star('recipes', true);
    expect([h.client.view.mock.calls.length, h.text('#plan-sections')]).toEqual([reads + 1, 'revision 3, 2 marks']);
    await actions.star('recipes', false);
    expect([h.client.view.mock.calls.length, h.text('#plan-sections')]).toEqual([reads + 2, 'revision 3, 1 marks']);
    expect(h.client.star.mock.calls).toEqual([[PLAN, 'recipes', true], [PLAN, 'recipes', false]]);
    expect(h.client.say).not.toHaveBeenCalled();
    expect(h.client.retry).not.toHaveBeenCalled();
    expect(h.text('#plan-turn')).toBe('ready');

    // Writing about a step: the message shows, her turn is under way, and the plan is read again.
    const about = { kind: 'step', key: 'add', intent: 'change', revision: 3 } as const;
    reads = h.client.view.mock.calls.length;
    // The page shows the message and her turn from the route's answer, before the plan is read again.
    const reread = gate<PlanViewJson>();
    h.client.view.mockImplementationOnce(() => reread.promise);
    const saying = actions.say('Scan it instead.', about);
    await h.settle();
    expect(h.client.sayAbout).toHaveBeenCalledWith(PLAN, 'Scan it instead.', about);
    expect(h.said().at(-1)).toContain('Scan it instead.');
    expect([h.text('#plan-turn'), h.text('#plan-live'), h.client.view.mock.calls.length]).toEqual(['thinking', `${PLANNER_NAME} is thinking…`, reads + 1]);
    reread.open(h.views.get(PLAN)!);
    await saying;
    expect(h.text('#plan-turn')).toBe('thinking');
    expect(h.said().filter((bubble) => bubble.includes('Scan it instead.'))).toHaveLength(1);

    // A refused keep rejects with its code after reading the plan again.
    h.client.keep.mockRejectedValueOnce(new PlanClientError('blueprint_changed', 'the planner reworded it', 409));
    const before = h.client.view.mock.calls.length;
    await expect(actions.keep('speed', 3)).rejects.toMatchObject({ code: 'blueprint_changed' });
    expect(h.client.view.mock.calls.length).toBe(before + 1);

    // A plan with no Blueprint yet shows the empty one, not the last plan's.
    await h.view.show(OTHER);
    expect(h.text('#plan-sections')).toBe(BLUEPRINT_EMPTY_TEXT);
    expect(h.$('#plan-flow').hidden).toBe(true);
  });

  it('gives the Blueprint the build view it read, approves through the route and reads the plan again, refused or not, and keeps the last build view when a read of it fails', async () => {
    const drawn: BlueprintView[] = [];
    const sections = (mount: HTMLElement) => {
      mount.append(document.createElement('p'));
      return { update: (view: BlueprintView) => { drawn.push(view); }, dispose: vi.fn() };
    };
    const h = harness({ blueprintParts: { sections } });
    const read: PlanBuildJson = {
      planId: PLAN, revision: 3, shape: 'agreed', sha256: 'b'.repeat(64), repo: 'pantry-pal', holds: [], limits: [], heists: [], dropped: [],
      blueprintFile: { path: '.gru-command/plans/pantry-pal-00000000.md', current: false }, approvals: [], mergedBy: 'owner', notesWaiting: [],
    };
    h.client.build.mockResolvedValue(read);
    await h.view.start();
    expect(h.client.build).toHaveBeenCalledWith(PLAN);
    expect([drawn.at(-1)!.build, drawn.at(-1)!.turn]).toEqual([read, 'idle']);
    const approved: PlanBuildApprovedJson = {
      approval: { approvalId: 'v3-1', planId: PLAN, revision: 3, sha256: 'b'.repeat(64), selected: ['shared-list'], moved: [], cancelled: [], blueprintFile: true, repo: 'pantry-pal', after: null, approvedAt: 't' },
      handedOver: [{ key: 'shared-list', title: 'Shared list', entryId: 'e1', state: 'queued' }],
      cancelled: [], again: false, words: 'The build plan for Pantry Pal was approved on the Plan page: GC started 1 heist, 0 wait.',
    };
    h.client.approveBuild.mockResolvedValueOnce(approved);
    let reads = h.client.view.mock.calls.length;
    const input = { revision: 3, sha256: 'b'.repeat(64), selected: ['shared-list'], blueprintFile: true };
    await expect(drawn.at(-1)!.actions.approveBuild!(input)).resolves.toEqual(approved);
    expect(h.client.approveBuild).toHaveBeenCalledWith(PLAN, input);
    expect(h.client.view.mock.calls.length).toBe(reads + 1);
    reads = h.client.view.mock.calls.length;
    h.client.approveBuild.mockRejectedValueOnce(new PlanClientError('build_stale', 'Margo wrote version 4 after version 3.', 409, { revision: 4, changes: [] }));
    await expect(drawn.at(-1)!.actions.approveBuild!(input)).rejects.toMatchObject({ code: 'build_stale', details: { revision: 4 } });
    expect(h.client.view.mock.calls.length).toBe(reads + 1);
    // A read of the build view that fails leaves the last one on show.
    h.client.build.mockRejectedValueOnce(new PlanClientError('plan_unreachable', 'GC did not answer'));
    await drawn.at(-1)!.actions.keep('speed', 3);
    expect(drawn.at(-1)!.build).toEqual(read);
  });

  it('agrees through the route, reads the plan and its build again, and has BUILD\'s snapshot read again as an approval does; a refusal tells BUILD nothing (#808 A5)', async () => {
    const drawn: BlueprintView[] = [];
    const sections = (mount: HTMLElement) => {
      mount.append(document.createElement('p'));
      return { update: (view: BlueprintView) => { drawn.push(view); }, dispose: vi.fn() };
    };
    const h = harness({ blueprintParts: { sections } });
    h.client.build.mockResolvedValue({
      planId: PLAN, revision: 3, shape: 'drafting', sha256: 'b'.repeat(64), repo: 'pantry-pal', holds: [], limits: [], heists: [], dropped: [],
      blueprintFile: { path: '.gru-command/plans/pantry-pal-00000000.md', current: false }, approvals: [], mergedBy: 'owner', notesWaiting: [],
      agree: { ready: true, words: null },
    });
    await h.view.start();
    const told = vi.fn();
    h.view.onAnswered(told);
    const [views, builds] = [h.client.view.mock.calls.length, h.client.build.mock.calls.length];
    const input = { revision: 3, sha256: 'b'.repeat(64) };
    await expect(drawn.at(-1)!.actions.agreeBlueprint!(input)).resolves.toEqual({ revision: 4 });
    expect(h.client.agreeBlueprint).toHaveBeenCalledWith(PLAN, input);
    expect([h.client.view.mock.calls.length > views, h.client.build.mock.calls.length > builds, told.mock.calls.length]).toEqual([true, true, 1]);
    h.client.agreeBlueprint.mockRejectedValueOnce(new PlanClientError('planner_working', 'Margo is working on Garden right now.', 409));
    await expect(drawn.at(-1)!.actions.agreeBlueprint!(input)).rejects.toMatchObject({ code: 'planner_working' });
    expect(told.mock.calls.length).toBe(1);
  });

  it('gives the Blueprint\'s parts the owner\'s notes and their actions: the tray\'s writes read the plan again with no turn; sending the notes starts one, and its message says it carries them', async () => {
    const drawn: BlueprintView[] = [];
    const sections = vi.fn((mount: HTMLElement) => {
      const line = Object.assign(document.createElement('p'), { className: 'part' });
      mount.append(line);
      return {
        update: (view: BlueprintView) => {
          drawn.push(view);
          line.textContent = view.notes.map((note) => `${note.id} ${note.status}`).join(', ');
        },
        dispose: vi.fn(),
      };
    });
    const h = harness({ blueprintParts: { sections } });
    await h.view.start();
    const { actions } = drawn.at(-1)!;
    const on = { part: 'section', key: 'what', quote: null, occurrence: null, revision: 3 } as const;
    let reads = h.client.view.mock.calls.length;
    await actions.addNote('Make it two lists.', on);
    await actions.addNote('Say who it is for.', { ...on, key: 'who' });
    expect(h.client.addNote.mock.calls).toEqual([[PLAN, 'Make it two lists.', on], [PLAN, 'Say who it is for.', { ...on, key: 'who' }]]);
    expect([h.client.view.mock.calls.length, h.text('#plan-sections')]).toEqual([reads + 2, 'N1 draft, N2 draft']);
    await actions.changeNote('N1', 'Make it one list per shop.');
    await actions.withdrawNote('N2');
    expect([h.client.changeNote.mock.calls, h.client.withdrawNote.mock.calls]).toEqual([[[PLAN, 'N1', 'Make it one list per shop.']], [[PLAN, 'N2']]]);
    expect([h.text('#plan-sections'), h.text('#plan-turn')]).toEqual(['N1 draft', 'ready']);
    // Sending: the message shows with what it carries, and her turn is under way.
    // The route's answer shows at once, before the plan is read again.
    reads = h.client.view.mock.calls.length;
    const reread = gate<PlanViewJson>();
    h.client.view.mockImplementationOnce(() => reread.promise);
    const sending = actions.sendNotes();
    await h.settle();
    expect(h.client.sendNotes).toHaveBeenCalledWith(PLAN);
    expect([h.text('#plan-turn'), h.text('#plan-live'), h.client.view.mock.calls.length]).toEqual(['thinking', `${PLANNER_NAME} is thinking…`, reads + 1]);
    expect(h.said().at(-1)).toBe('With your note on version 3 of the BlueprintHere is a note on the Blueprint.');
    reread.open(h.views.get(PLAN)!);
    await sending;
    expect([h.text('#plan-sections'), h.text('#plan-turn')]).toEqual(['N1 sent', 'thinking']);
    expect(h.said().filter((bubble) => bubble.includes('Here is a note'))).toHaveLength(1);
    // A refused write rejects with its code after reading the plan again.
    h.client.reopenNote.mockRejectedValueOnce(new PlanClientError('note_not_closed', 'note N1 is not closed', 409));
    reads = h.client.view.mock.calls.length;
    await expect(actions.reopenNote('N1')).rejects.toMatchObject({ code: 'note_not_closed' });
    expect(h.client.view.mock.calls.length).toBe(reads + 1);
    expect(h.client.say).not.toHaveBeenCalled();
  });

  it('says under Waiting on you how many notes wait to be sent, and leads to them; a sent note, an archived plan or none leaves it out', async () => {
    const showNotes = vi.fn(() => true);
    const sections = (mount: HTMLElement) => {
      mount.append(Object.assign(document.createElement('p'), { textContent: 'sections' }));
      return { update: vi.fn(), showNotes, dispose: vi.fn() };
    };
    const h = harness({ blueprintParts: { sections } });
    const note = (id: string, status: 'draft' | 'sent'): PlanNoteJson => ({
      id, from: 'owner', finding: null, research: null, text: 'Make it two lists.', on: { part: 'section', key: 'what', quote: null, occurrence: null, revision: 3 }, status, addedAt: 't',
      sent: status === 'sent' ? { at: 't', messageId: 1, revision: 3 } : null, closing: null, earlier: [],
    });
    const notes = async (planId: string, list: readonly PlanNoteJson[], status: 'planning' | 'archived' = 'planning'): Promise<void> => {
      const view = h.views.get(planId)!;
      h.views.set(planId, { ...view, plan: { ...view.plan, status }, notes: [...list] });
      h.stream().onEvent({ type: 'plan' });
      await h.settle();
    };
    const row = () => h.$<HTMLButtonElement>('#plan-notes-waiting');
    const count = (): string | undefined => h.$('.plan-doc__row--wait').dataset['count'];
    // Under 1100px the row shows only while it holds one of its buttons
    // (plan-for-you.css): three cards alone are FOR YOU's.
    const asides = (): string | undefined => h.$('.plan-doc__row--wait').dataset['aside'];
    await h.view.start();
    expect([row().hidden, asides()]).toEqual([true, '0']);
    await notes(PLAN, [note('N1', 'draft'), note('N2', 'sent'), note('N3', 'draft')]);
    expect(asides()).toBe('1');
    // In the header's first row, after Where this stands (the list under
    // Waiting on you went, owner ruling 2026-12-19, option A); the end
    // card counts it with the three cards.
    expect([row().hidden, row().textContent, row().title]).toEqual([false, '2 notes to send', 'In Your notes, under each chapter']);
    expect(row().parentElement?.classList.contains('plan-doc__row--wait')).toBe(true);
    expect(count()).toBe('4');
    row().click();
    expect(showNotes).toHaveBeenCalledTimes(1);
    await notes(PLAN, [note('N1', 'draft'), note('N2', 'sent')]);
    expect(row().textContent).toBe('1 note to send');
    await notes(PLAN, [note('N2', 'sent')]);
    expect(row().hidden).toBe(true);
    // An archived plan sends nothing.
    await notes(PLAN, [note('N1', 'draft')], 'archived');
    expect(row().hidden).toBe(true);
    // With no card waiting, the notes are what waits: "nothing is waiting" would say otherwise.
    await h.view.show(OTHER);
    expect(count()).toBe('0');
    await notes(OTHER, [note('N1', 'draft')]);
    expect([row().hidden, row().textContent, count()]).toEqual([false, '1 note to send', '1']);
  });

  it('says under Waiting on you how many of a Challenge\'s findings wait to be sorted, and leads to the card; sorted, or on an archived plan, it goes', async () => {
    const h = harness();
    const finding = (id: string, sorted: boolean): PlanHelperRunJson['findings'][number] => ({
      id, reader: 'skeptic', weight: 'look', says: `Finding ${id}.`, on: { part: 'section', key: 'what', quote: null, occurrence: null },
      sorted: sorted ? { how: 'dropped', note: null, at: 't' } : null,
    });
    const helpers = async (list: readonly PlanHelperRunJson['findings'][number][], status: 'planning' | 'archived' = 'planning'): Promise<void> => {
      const view = h.views.get(PLAN)!;
      h.views.set(PLAN, {
        ...view, plan: { ...view.plan, status },
        helpers: [{ id: 'H1', kind: 'challenge', revision: 3, startedAt: 't', readers: [{ reader: 'skeptic', state: 'done', waits: null, detail: null, endedAt: 't' }], findings: [...list], running: false }],
      });
      h.stream().onEvent({ type: 'plan' });
      await h.settle();
    };
    const row = () => h.$<HTMLButtonElement>('#plan-challenge-waiting');
    const count = (): string | undefined => h.$('.plan-doc__row--wait').dataset['count'];
    await h.view.start();
    expect(row().hidden).toBe(true);
    await helpers([finding('F1', true), finding('F2', false), finding('F3', false), finding('F4', false)]);
    // In the header's first row (owner ruling 2026-12-19, option A).
    expect([row().hidden, row().textContent, row().title]).toEqual([false, 'Challenge · 3 to sort', 'One at a time, over the Blueprint']);
    expect(row().parentElement?.classList.contains('plan-doc__row--wait')).toBe(true);
    // Three cards and the Challenge's row: the end card counts rows, not findings.
    expect(count()).toBe('4');
    row().click();
    expect((document.activeElement as HTMLElement | null)?.dataset['finding']).toBe('F2');
    await helpers([finding('F1', true)]);
    expect([row().hidden, count()]).toEqual([true, '3']);
    await helpers([finding('F1', false)], 'archived');
    expect(row().hidden).toBe(true);
  });

  it('keeps a Blueprint part\'s elements while its plan is shown: the focus and what the owner typed survive a read the plan\'s stream asks for', async () => {
    const disposed = vi.fn();
    const sections = (mount: HTMLElement) => {
      const input = Object.assign(document.createElement('input'), { className: 'part-input' });
      const seen = Object.assign(document.createElement('p'), { className: 'part-seen' });
      mount.append(input, seen);
      return {
        update: (view: BlueprintView) => { seen.textContent = `${view.questions.length} cards`; },
        dispose: disposed,
      };
    };
    const h = harness({ blueprintParts: { sections } });
    await h.view.start();
    const input = h.$<HTMLInputElement>('#plan-sections .part-input');
    input.focus();
    input.value = 'Ask about the shop';
    h.views.set(PLAN, { ...h.views.get(PLAN)!, questions: [...h.views.get(PLAN)!.questions, card('late', 6)] });
    const reads = h.client.view.mock.calls.length;
    h.stream().onEvent({ type: 'plan' });
    await h.settle();
    expect(h.client.view.mock.calls.length).toBe(reads + 1);
    expect(h.text('#plan-sections .part-seen')).toBe('6 cards');
    expect([h.$('#plan-sections .part-input'), input.value, document.activeElement]).toEqual([input, 'Ask about the shop', input]);
    expect(disposed).not.toHaveBeenCalled();
    // Another plan, then leaving the page: let go once, then nothing left to let go.
    await h.view.show(OTHER);
    expect(disposed).toHaveBeenCalledTimes(1);
    await h.view.show(PLAN);
    h.view.stop();
    expect(disposed).toHaveBeenCalledTimes(2);
    expect(h.text('#plan-sections')).toBe(BLUEPRINT_EMPTY_TEXT);
  });

  it('reads the plan again after a refused message about the Blueprint, and a message whose plan was left while it was sent stays out of the plan now shown', async () => {
    const drawn: BlueprintView[] = [];
    const sections = (mount: HTMLElement) => ({ update: (view: BlueprintView) => { drawn.push(view); mount.textContent = `revision ${view.blueprint.revision}`; }, dispose: () => undefined });
    const h = harness({ blueprintParts: { sections } });
    await h.view.start();
    const { actions } = drawn.at(-1)!;
    const about = { kind: 'assumption', key: 'sync-speed', intent: 'ask', revision: 3 } as const;
    h.client.sayAbout.mockRejectedValueOnce(new PlanClientError('blueprint_changed', 'revision 3 is no longer the current one', 409));
    const reads = h.client.view.mock.calls.length;
    await expect(actions.say('Why a minute?', about)).rejects.toMatchObject({ code: 'blueprint_changed' });
    expect(h.client.view.mock.calls.length).toBe(reads + 1);
    expect(h.said().some((bubble) => bubble.includes('Why a minute?'))).toBe(false);
    expect(h.text('#plan-turn')).toBe('ready');

    // Sent, but the owner moved to another plan before the answer came.
    const slow = gate<Awaited<ReturnType<typeof h.client.sayAbout>>>();
    h.client.sayAbout.mockImplementationOnce(async () => slow.promise);
    const sending = actions.say('Why a minute?', about);
    await h.view.show(OTHER);
    const otherReads = h.client.view.mock.calls.length;
    slow.open({ message: { ...msg(40, 'owner', 'Why a minute?'), about }, turn: { state: 'thinking', partial: '' } });
    await sending;
    await h.settle();
    expect(h.view.shownPlanId).toBe(OTHER);
    expect([h.said(), h.text('#plan-turn'), h.client.view.mock.calls.length]).toEqual([[], 'ready', otherReads]);
  });

  it('hands the parts the revision list, a revision, and the deck opened at a step\'s card', async () => {
    const drawn: BlueprintView[] = [];
    const sections = (mount: HTMLElement) => ({ update: (view: BlueprintView) => { drawn.push(view); mount.textContent = 'drawn'; }, dispose: () => undefined });
    const deck = deckDouble();
    const h = harness({ blueprintParts: { sections }, mountDeck: deck.mount });
    await h.view.start();
    const { actions } = drawn.at(-1)!;
    expect(await actions.revisions()).toEqual([{ planId: PLAN, revision: 3, createdAt: 't', format: 1, shape: null, chars: 60 }]);
    expect((await actions.revision(2)).revision).toBe(2);
    expect([h.client.revisions.mock.calls, h.client.blueprint.mock.calls]).toEqual([[[PLAN]], [[PLAN, 2]]]);
    expect(() => actions.openDeckAt('no-such-card')).toThrow('"no-such-card" is not a card the deck holds');
    // A withdrawn card is no longer in the deck.
    expect(() => actions.openDeckAt('gone')).toThrow('"gone" is not a card the deck holds');
    expect(deck.mounts).toHaveLength(0);
    // The answered card, to see it: the deck opens there, not at the first that waits.
    actions.openDeckAt('done');
    expect(deck.mounts.map((mount) => mount.options.startAt)).toEqual(['done']);
    expect(h.$('#plan-deck-layer').hidden).toBe(false);
    // The deck button opens it where it always did.
    deck.mounts[0]!.options.onClose();
    h.answerQuestions();
    expect(deck.mounts.map((mount) => mount.options.startAt)).toEqual(['done', undefined]);
    deck.mounts[1]!.options.onClose();
    // A part of the plan just left opens no deck, though the plan shown has a card of that name.
    h.views.set(OTHER, { ...h.views.get(OTHER)!, questions: [card('done', 1, { planId: OTHER })] });
    await h.view.show(OTHER);
    actions.openDeckAt('done');
    expect([deck.mounts.length, h.$('#plan-deck-layer').hidden]).toEqual([2, true]);
  });

  it('tells the deck whether the flow diagram is drawn, when it opens and with each read, and its way to the diagram closes it onto How it works', async () => {
    // A flow part with no large view: the diagram is put in view under the top bar.
    const flow = (mount: HTMLElement) => ({ update: () => { mount.textContent = 'the flow'; }, dispose: () => undefined });
    const sections = (mount: HTMLElement) => ({ update: () => { mount.textContent = 'sections'; }, dispose: () => undefined });
    const deck = deckDouble();
    const h = harness({ blueprintParts: { flow, sections }, mountDeck: deck.mount });
    await h.view.start();
    // Revision 3 is phase 1's Markdown: no flow to show.
    h.answerQuestions();
    expect(deck.mounts[0]!.options.hasFlow).toBe(false);
    // Her first flow comes in while the deck is up.
    const view = h.views.get(PLAN)!;
    h.views.set(PLAN, { ...view, plan: { ...view.plan, blueprintRevision: 4 }, blueprint: {
      planId: PLAN, revision: 4, createdAt: 't', format: 2,
      document: { flow: { lanes: [], steps: [] } } as unknown as Extract<PlanBlueprintJson, { format: 2 }>['document'],
    } });
    h.stream().onEvent({ type: 'plan' });
    await h.settle();
    expect(deck.update.mock.calls.at(-1)?.[1]).toBe(true);
    expect(h.$('#plan-flow').hidden).toBe(false);
    const scrolled = vi.fn();
    h.$('#plan-flow').scrollIntoView = scrolled;
    deck.mounts[0]!.options.onShowFlow();
    expect([deck.destroy.mock.calls.length, h.$('#plan-deck-layer').hidden]).toEqual([1, true]);
    // A browser focuses a plain element only with a tabindex, and the focus
    // does not scroll, so the diagram is brought into view first.
    expect([h.$('#plan-flow').getAttribute('tabindex'), scrolled.mock.calls]).toEqual(['-1', [[{ block: 'start' }]]]);
    expect(document.activeElement).toBe(h.$('#plan-flow'));
    // Opened again, it knows the flow is drawn.
    h.answerQuestions();
    expect(deck.mounts[1]!.options.hasFlow).toBe(true);
  });

  it('the deck\'s "See how … works" opens the diagram\'s large view straight away, once the deck is put away', async () => {
    const shown = vi.fn();
    const flow = (mount: HTMLElement) => ({ update: () => { mount.textContent = 'the flow'; }, show: () => shown(document.querySelector('#plan-deck-layer')?.hasAttribute('hidden')), dispose: () => undefined });
    // The flow-only stand-in document is not one the real sections can draw.
    const sections = (mount: HTMLElement) => ({ update: () => { mount.textContent = 'sections'; }, dispose: () => undefined });
    const deck = deckDouble();
    const h = harness({ blueprintParts: { flow, sections }, mountDeck: deck.mount });
    await h.view.start();
    const view = h.views.get(PLAN)!;
    h.views.set(PLAN, { ...view, plan: { ...view.plan, blueprintRevision: 4 }, blueprint: {
      planId: PLAN, revision: 4, createdAt: 't', format: 2,
      document: { flow: { lanes: [], steps: [] } } as unknown as Extract<PlanBlueprintJson, { format: 2 }>['document'],
    } });
    h.stream().onEvent({ type: 'plan' });
    await h.settle();
    h.answerQuestions();
    const scrolled = vi.fn();
    h.$('#plan-flow').scrollIntoView = scrolled;
    deck.mounts[0]!.options.onShowFlow();
    // The deck is gone first, then the large view opens; the column is not scrolled.
    expect([deck.destroy.mock.calls.length, shown.mock.calls]).toEqual([1, [[true]]]);
    expect(scrolled).not.toHaveBeenCalled();
  });

  it('lets go of the last plan\'s Blueprint as soon as another plan is chosen, before that plan is read', async () => {
    const dispose = vi.fn();
    const sections = (mount: HTMLElement) => ({ update: () => { mount.textContent = 'Pantry Pal drawn'; }, dispose });
    const h = harness({ blueprintParts: { sections } });
    await h.view.start();
    const slow = gate<PlanViewJson>();
    h.client.view.mockImplementationOnce(async () => slow.promise);
    const showing = h.view.show(OTHER);
    expect([dispose.mock.calls.length, h.text('#plan-sections')]).toEqual([1, BLUEPRINT_EMPTY_TEXT]);
    slow.open(h.views.get(OTHER)!);
    await showing;
    expect(h.view.shownPlanId).toBe(OTHER);
  });

  it('names the earlier revision the Blueprint page shows in the pane\'s heading, and the latest again for another plan', async () => {
    const h = harness();
    await h.view.start();
    expect(h.text('#plan-doc-title')).toBe('Blueprint · version 3');
    const select = h.$<HTMLSelectElement>('#plan-bp-revision');
    select.value = '1';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await h.settle();
    expect(h.client.blueprint).toHaveBeenCalledWith(PLAN, 1);
    expect(h.text('#plan-doc-title')).toBe('Blueprint · version 1 of 3');
    // A read of the plan keeps naming it.
    h.stream().onEvent({ type: 'plan' });
    await h.settle();
    expect(h.text('#plan-doc-title')).toBe('Blueprint · version 1 of 3');
    h.$('.plan-bp__back').click();
    expect(h.text('#plan-doc-title')).toBe('Blueprint · version 3');
    select.value = '1';
    h.$<HTMLSelectElement>('#plan-bp-revision').value = '1';
    h.$('#plan-bp-revision').dispatchEvent(new Event('change', { bubbles: true }));
    await h.settle();
    expect(h.text('#plan-doc-title')).toBe('Blueprint · version 1 of 3');
    // Another plan opens at its latest.
    h.views.set(OTHER, { ...h.views.get(OTHER)!, plan: { ...summary(OTHER, 'Invoice export'), blueprintRevision: 2 }, blueprint: { planId: OTHER, revision: 2, createdAt: 't', format: 1, body: '# Invoice export' } });
    await h.view.show(OTHER);
    expect(h.text('#plan-doc-title')).toBe('Blueprint · version 2');
  });

  it('closes the deck when another plan is shown', async () => {
    const deck = deckDouble();
    const h = harness({ mountDeck: deck.mount });
    await h.view.start();
    h.answerQuestions();
    await h.view.show(OTHER);
    expect(deck.destroy).toHaveBeenCalledTimes(1);
    expect(h.$('#plan-deck-layer').hidden).toBe(true);
    // Nothing waits on the other plan: FOR YOU says so, no deck to answer.
    expect([h.forYouRoot.dataset['state'], h.fyRow('questions')]).toEqual(['clear', null]);
  });

  it('holds the focus in the deck while it is up: the card takes it, nothing outside it can, Escape puts it away', async () => {
    const h = harness({ mountDeck: mountPlanDeck });
    await h.view.start();
    h.forYou();
    const button = h.fyRow('questions')!.querySelector<HTMLButtonElement>('.plan-fy__act')!;
    // The page has focusable things everywhere before the deck is up: the
    // top bar's PLAN and BUILD links and theme toggle among them.
    expect(focusableOutside(h.$('#plan-deck-layer'))).toEqual(expect.arrayContaining(['a PLAN', 'a BUILD', 'button#theme-toggle theme']));
    button.focus();
    button.click();
    const layer = h.$('#plan-deck-layer');
    expect(layer.getAttribute('role')).toBe('dialog');
    expect(layer.getAttribute('aria-modal')).toBe('true');
    expect(document.activeElement).toBe(layer.querySelector('.plan-deck__card'));
    expect(focusableOutside(layer)).toEqual([]);
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(layer.hidden).toBe(true);
    expect(document.querySelectorAll('[inert]')).toHaveLength(0);
    expect(document.activeElement).toBe(button);
  });

  it('puts the focus back on the end card when the deck opened from it is put away', async () => {
    const h = harness({ mountDeck: mountPlanDeck });
    const view = h.views.get(PLAN)!;
    h.views.set(PLAN, { ...view, blueprint: { planId: PLAN, revision: 3, createdAt: 't', format: 2, document: exampleDocument(PANTRY_AGREED) } });
    await h.view.start();
    h.$<HTMLButtonElement>('#plan-tab-build').click();
    h.$<HTMLButtonElement>('#plan-chapter-next').click();
    const answer = h.$<HTMLButtonElement>('#plan-end-waiting button');
    answer.focus();
    answer.click();
    const layer = h.$('#plan-deck-layer');
    expect(document.activeElement).toBe(layer.querySelector('.plan-deck__card'));
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect([layer.hidden, document.activeElement === h.$('#plan-end-waiting button')]).toEqual([true, true]);
    // Every card answered meanwhile: its button went, and the end card takes it.
    answer.click();
    h.views.set(PLAN, { ...h.views.get(PLAN)!, questions: [] });
    h.stream().onEvent({ type: 'plan' });
    await h.settle();
    layer.querySelector<HTMLElement>('.plan-deck__card')?.focus();
    layer.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect([layer.hidden, document.activeElement === h.$('#plan-chapter-end')]).toEqual([true, true]);
  });

  it('Escape never drops typed words: the note and "What instead?" are there again when the deck reopens', async () => {
    const h = harness({ mountDeck: mountPlanDeck });
    await h.view.start();
    const layer = h.$('#plan-deck-layer');
    const escape = (target: Element, init: KeyboardEventInit = {}): void => {
      target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ...init }));
    };
    const field = (name: string): HTMLInputElement | HTMLTextAreaElement => layer.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[data-deck-field="${name}"]`)!;
    const typeIn = (target: HTMLInputElement | HTMLTextAreaElement, text: string): void => {
      target.value = text;
      target.dispatchEvent(new Event('input', { bubbles: true }));
    };
    h.answerQuestions();
    layer.querySelector('.plan-deck__card')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', bubbles: true, cancelable: true }));
    typeIn(field('note'), 'Only if it stays cheap');
    // An Escape that ends an input method's composition is the input method's.
    escape(field('note'), { isComposing: true });
    expect(layer.hidden).toBe(false);
    escape(field('note'));
    expect(layer.hidden).toBe(true);
    h.answerQuestions();
    expect(field('note').value).toBe('Only if it stays cheap');
    expect(layer.querySelector<HTMLElement>('.plan-deck__talk')!.hidden).toBe(false);
    // The keep card's "What instead?" too, with Change it still chosen.
    await h.client.park(PLAN, 'data-storage');
    h.$<HTMLButtonElement>('.plan-deck__close').click();
    h.stream().onEvent({ type: 'plan' });
    await h.settle();
    h.answerQuestions();
    expect(layer.querySelector('.plan-deck__question')!.textContent).toBe('How do you sign in?');
    layer.querySelector('.plan-deck__card')!.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true, cancelable: true }));
    typeIn(field('words'), 'A four-digit code');
    escape(field('words'));
    expect(layer.hidden).toBe(true);
    h.answerQuestions();
    expect(field('words').value).toBe('A four-digit code');
    expect(layer.querySelector<HTMLElement>('[data-choice="change"]')!.getAttribute('aria-checked')).toBe('true');
  });

  describe('a closed deck and the next sitting', () => {
    const REWORDED = 'Who may see the pantry?';
    const setup = async () => {
      const h = harness({ mountDeck: mountPlanDeck });
      await h.view.start();
      const layer = h.$('#plan-deck-layer');
      const card = (): HTMLElement => layer.querySelector<HTMLElement>('.plan-deck__card')!;
      const key = (target: Element, name: string): void => {
        target.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));
      };
      const note = (): HTMLTextAreaElement => layer.querySelector<HTMLTextAreaElement>('[data-deck-field="note"]')!;
      const typeNote = (text: string): void => {
        key(card(), 'c');
        note().value = text;
        note().dispatchEvent(new Event('input', { bubbles: true }));
      };
      const press = (label: string): void => {
        [...layer.querySelectorAll<HTMLButtonElement>('button')].find((node) => node.textContent?.trim() === label)!.click();
      };
      const open = (): void => h.answerQuestions();
      const notice = (): string | null => {
        const line = layer.querySelector<HTMLElement>('.plan-deck__notice')!;
        return line.hidden ? null : line.textContent;
      };
      const checked = (): string | undefined => layer.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]')?.dataset['choice'];
      /** Margo rewords the first card: its option ids stay, their meaning moves. */
      const reword = (): void => {
        const view = h.views.get(PLAN)!;
        h.views.set(PLAN, {
          ...view,
          questions: view.questions.map((entry) => entry.key === 'data-storage' ? { ...entry, cardRevision: 2, card: { ...entry.card, question: REWORDED } } : entry),
        });
      };
      /** What a screen reader says of the card on top of its name: the
       * elements its aria-describedby names, in order. */
      const description = (): string => (card().getAttribute('aria-describedby') ?? '').split(' ')
        .map((id) => document.getElementById(id)?.textContent ?? '').join(' | ');
      return { h, layer, card, key, note, typeNote, press, open, notice, checked, reword, description };
    };

    it('a card Margo reworded while the deck was closed says so, shows her pick again and keeps only the note', async () => {
      const t = await setup();
      t.open();
      t.layer.querySelector<HTMLButtonElement>('[data-choice="local"]')!.click();
      t.typeNote('only if it stays on our phones');
      t.key(t.card(), 'Escape');
      t.reword();
      t.h.stream().onEvent({ type: 'plan' });
      await t.h.settle();
      t.open();
      expect(t.layer.querySelector('.plan-deck__question')!.textContent).toBe(REWORDED);
      const line = "Margo changed this card, so your earlier pick was set back to Margo's. Read it again before you answer.";
      expect(t.notice()).toBe(line);
      // It is read out as the card comes up: the focus is on the card, and
      // the line is part of what the card says.
      expect(document.activeElement).toBe(t.card());
      expect(t.description()).toBe(`${t.h.views.get(PLAN)!.questions[0]!.card.context} | ${line}`);
      expect(t.checked()).toBe('shared');
      expect(t.note().value).toBe('only if it stays on our phones');
      t.key(t.card(), 'Enter');
      await t.h.settle();
      expect(t.h.client.answer).toHaveBeenLastCalledWith(PLAN, 'data-storage', { answer: { kind: 'option', optionId: 'shared' }, note: 'only if it stays on our phones', cardRevision: 2 });
    });

    it('an answer refused for a reworded card after the deck closed says in the next sitting that it was not saved', async () => {
      const t = await setup();
      const refusal = gate<PlanViewQuestionJson>();
      t.h.client.answer.mockImplementationOnce(() => refusal.promise);
      t.open();
      t.layer.querySelector<HTMLButtonElement>('[data-choice="local"]')!.click();
      t.press('Lock it in');
      t.key(t.card(), 'Escape');
      expect(t.layer.hidden).toBe(true);
      t.reword();
      refusal.fail(new PlanClientError('question_changed', 'the card was reworded', 409));
      await t.h.settle();
      t.open();
      expect(t.layer.querySelector('.plan-deck__question')!.textContent).toBe(REWORDED);
      const line = "Margo reworded this card while you were on it, so your answer was not saved and your earlier pick was set back to Margo's. This is the new wording: answer it again.";
      expect(t.notice()).toBe(line);
      expect(document.activeElement).toBe(t.card());
      expect(t.description()).toBe(`${t.h.views.get(PLAN)!.questions[0]!.card.context} | ${line}`);
      expect(t.checked()).toBe('shared');
    });

    it('a question sent with "Ask Margo first" does not come back in the box when the deck closed while it was sent', async () => {
      const t = await setup();
      const sending = gate<Awaited<ReturnType<typeof t.h.client.say>>>();
      t.h.client.say.mockImplementationOnce(() => sending.promise);
      t.open();
      t.typeNote('Is a server expensive?');
      t.press('Ask Margo first');
      t.key(t.note(), 'Escape');
      expect(t.layer.hidden).toBe(true);
      sending.open({ message: msg(10, 'owner', 'Is a server expensive?', 'data-storage'), turn: { state: 'thinking', partial: '' } });
      await t.h.settle();
      t.open();
      expect(t.note().value).toBe('');
      expect(t.notice()).toBe('You asked Margo: “Is a server expensive?” She answers in the conversation; this card stays open.');
      t.key(t.card(), 'Enter');
      await t.h.settle();
      expect(t.h.client.say).toHaveBeenCalledTimes(1);
      expect(t.h.client.answer).toHaveBeenLastCalledWith(PLAN, 'data-storage', { answer: { kind: 'option', optionId: 'shared' }, note: null, cardRevision: 1 });
    });

    it('a question sent with "Ask Margo first" leaves the box of a deck opened again before it got through', async () => {
      const t = await setup();
      const sending = gate<Awaited<ReturnType<typeof t.h.client.say>>>();
      t.h.client.say.mockImplementationOnce(() => sending.promise);
      t.open();
      t.typeNote('Is a server expensive?');
      t.press('Ask Margo first');
      t.key(t.note(), 'Escape');
      // Opened again while the question is still on its way: it starts with
      // the words in the box, as the closed deck had them.
      t.open();
      expect(t.note().value).toBe('Is a server expensive?');
      sending.open({ message: msg(10, 'owner', 'Is a server expensive?', 'data-storage'), turn: { state: 'thinking', partial: '' } });
      await t.h.settle();
      expect(t.note().value).toBe('');
      expect(t.notice()).toBe('You asked Margo: “Is a server expensive?” She answers in the conversation; this card stays open.');
      expect(t.layer.querySelector('.plan-deck__live')!.textContent).toBe('You asked Margo: “Is a server expensive?” She answers in the conversation; this card stays open.');
      t.key(t.card(), 'Enter');
      await t.h.settle();
      expect(t.h.client.say).toHaveBeenCalledTimes(1);
      expect(t.h.client.answer).toHaveBeenLastCalledWith(PLAN, 'data-storage', { answer: { kind: 'option', optionId: 'shared' }, note: null, cardRevision: 1 });
    });

    it('a question sent with "Ask Margo first" leaves the box of a deck opened and closed again before it got through', async () => {
      const t = await setup();
      const sending = gate<Awaited<ReturnType<typeof t.h.client.say>>>();
      t.h.client.say.mockImplementationOnce(() => sending.promise);
      t.open();
      t.typeNote('Is a server expensive?');
      t.press('Ask Margo first');
      t.key(t.note(), 'Escape');
      // Opened again with the words in the box, and closed again, while the
      // question is still on its way: the next sitting starts from this deck.
      t.open();
      expect(t.note().value).toBe('Is a server expensive?');
      t.key(t.note(), 'Escape');
      expect(t.layer.hidden).toBe(true);
      sending.open({ message: msg(10, 'owner', 'Is a server expensive?', 'data-storage'), turn: { state: 'thinking', partial: '' } });
      await t.h.settle();
      t.open();
      expect(t.note().value).toBe('');
      expect(t.notice()).toBe('You asked Margo: “Is a server expensive?” She answers in the conversation; this card stays open.');
      t.key(t.card(), 'Enter');
      await t.h.settle();
      expect(t.h.client.say).toHaveBeenCalledTimes(1);
      expect(t.h.client.answer).toHaveBeenLastCalledWith(PLAN, 'data-storage', { answer: { kind: 'option', optionId: 'shared' }, note: null, cardRevision: 1 });
    });

    it('a question sent with "Ask Margo first" leaves the box of a deck opened and closed again, then of the deck shown after another plan', async () => {
      const t = await setup();
      const sending = gate<Awaited<ReturnType<typeof t.h.client.say>>>();
      t.h.client.say.mockImplementationOnce(() => sending.promise);
      t.open();
      t.typeNote('Is a server expensive?');
      t.press('Ask Margo first');
      t.key(t.note(), 'Escape');
      t.open();
      t.key(t.note(), 'Escape');
      // Another plan's deck is up when the question gets through: it is not
      // the one to tell, the plan's own closed deck is.
      t.h.views.set(OTHER, { ...t.h.views.get(OTHER)!, questions: [{ ...card('data-storage', 1), planId: OTHER }] });
      await t.h.view.show(OTHER);
      t.open();
      sending.open({ message: msg(10, 'owner', 'Is a server expensive?', 'data-storage'), turn: { state: 'thinking', partial: '' } });
      await t.h.settle();
      expect(t.notice()).toBeNull();
      t.key(t.card(), 'Escape');
      await t.h.view.show(PLAN);
      t.open();
      expect(t.note().value).toBe('');
      expect(t.notice()).toBe('You asked Margo: “Is a server expensive?” She answers in the conversation; this card stays open.');
    });

    it('words typed over the question in the deck opened again stay when it gets through', async () => {
      const t = await setup();
      const sending = gate<Awaited<ReturnType<typeof t.h.client.say>>>();
      t.h.client.say.mockImplementationOnce(() => sending.promise);
      t.open();
      t.typeNote('Is a server expensive?');
      t.press('Ask Margo first');
      t.key(t.note(), 'Escape');
      t.open();
      t.typeNote('only if it is cheap');
      sending.open({ message: msg(10, 'owner', 'Is a server expensive?', 'data-storage'), turn: { state: 'thinking', partial: '' } });
      await t.h.settle();
      expect(t.note().value).toBe('only if it is cheap');
      expect(t.notice()).toBe('You asked Margo: “Is a server expensive?” She answers in the conversation; this card stays open.');
    });
  });

  it('lets the real deck say Margo recorded the card on screen from the conversation, not that she took it back', async () => {
    const h = harness({ mountDeck: mountPlanDeck });
    await h.view.start();
    h.answerQuestions();
    const layer = h.$('#plan-deck-layer');
    expect(layer.querySelector('.plan-deck__question')!.textContent).toBe('Question data-storage?');
    // Margo records the answer from what the owner said in the conversation.
    const view = h.views.get(PLAN)!;
    h.views.set(PLAN, {
      ...view,
      questions: view.questions.map((entry) => entry.key === 'data-storage'
        ? { ...entry, status: 'answered', answer: { kind: 'option', optionId: 'local' }, note: 'on each phone', answeredBy: 'planner', answeredAt: 't' }
        : entry),
    });
    h.stream().onEvent({ type: 'plan' });
    await h.settle();
    expect(layer.querySelector('.plan-deck__gone')!.textContent).toBe(`${PLANNER_NAME} recorded your answer from the conversation: On each phone.`);
  });

  it('runs a sitting through the real deck: answers and parks reach the routes, and Change answers again from the end screen', async () => {
    vi.spyOn(window, 'matchMedia').mockImplementation((query: string) => ({ matches: query.includes('reduce'), media: query, addEventListener: () => undefined, removeEventListener: () => undefined }) as unknown as MediaQueryList);
    const h = harness({ mountDeck: mountPlanDeck });
    await h.view.start();
    h.answerQuestions();
    const layer = h.$('#plan-deck-layer');
    const title = (): string => layer.querySelector('.plan-deck__question')!.textContent ?? '';
    const press = async (label: string, index = 0): Promise<void> => {
      const buttons = [...layer.querySelectorAll<HTMLButtonElement>('button')].filter((node) => node.textContent?.trim() === label);
      buttons[index]!.click();
      await h.settle();
    };
    expect(title()).toBe('Question data-storage?');
    await press('Lock it in');
    expect(h.client.answer).toHaveBeenLastCalledWith(PLAN, 'data-storage', { answer: { kind: 'option', optionId: 'shared' }, note: null, cardRevision: 1 });
    expect(title()).toBe('How do you sign in?');
    await press('Park it');
    expect(h.client.park).toHaveBeenLastCalledWith(PLAN, 'sign-in');
    expect(title()).toBe('Question parked-one?');
    await press('Lock it in');
    // The card parked in this sitting comes round again at the end.
    expect(title()).toBe('How do you sign in?');
    await press('Lock it in');
    expect(h.client.answer).toHaveBeenLastCalledWith(PLAN, 'sign-in', { answer: { kind: 'keep' }, note: null, cardRevision: 1 });
    expect(title()).toBe('3 answers');
    expect([...layer.querySelectorAll('.plan-deck__sum-answer')].map((node) => node.textContent)).toEqual(['A shared account', 'A shared account', 'Emailed link · kept']);
    // Change reopens the first answer; another choice is recorded on it.
    await press('Change', 0);
    expect(layer.querySelector('.plan-deck__head .lbl')!.textContent).toBe('Question 1 of 3 · Changing your answer');
    layer.querySelector<HTMLButtonElement>('[data-choice="local"]')!.click();
    await press('Lock it in');
    expect(h.client.answer).toHaveBeenLastCalledWith(PLAN, 'data-storage', { answer: { kind: 'option', optionId: 'local' }, note: null, cardRevision: 1 });
    expect(layer.querySelector('.plan-deck__sum-answer')!.textContent).toBe('On each phone');
    await press('Done');
    expect(layer.hidden).toBe(true);
    // Nothing is left to answer: FOR YOU's row turns yellow, Margo reads
    // the answers next, and it takes the focus (never the body), so its
    // words are heard (owner ruling 2026-12-19, option A).
    const yellow = h.forYouRoot.querySelector<HTMLElement>('.plan-fy__row[data-kind="answered"]')!;
    expect(document.activeElement).toBe(yellow);
    expect([yellow.querySelector('.plan-fy__title')?.textContent, yellow.querySelector('.plan-fy__on')?.textContent]).toEqual([
      'You answered 4 cards. Margo reads your answers next.', 'Margo is on it',
    ]);
    expect(h.text('#plan-fy-headline')).toBe('Nothing else waits on you in Pantry Pal');
    const decided = [...h.root.querySelectorAll<HTMLElement>('#plan-decided .plan-q')];
    expect(decided.map((row) => [row.dataset['key'], row.querySelector('.plan-q__line')?.textContent])).toEqual([
      ['data-storage', 'On each phone'],
      ['sign-in', 'Emailed link · kept'],
      ['parked-one', 'A shared account'],
      ['done', 'On each phone'],
    ]);
  });
});

describe('Plan room helpers', () => {
  it('reads the plan id from the address and writes it back', () => {
    expect(planIdFromPath('/plan')).toBeNull();
    expect(planIdFromPath('/plan/')).toBeNull();
    expect(planIdFromPath('/plan/plan-0123456789ab')).toBe('plan-0123456789ab');
    expect(planIdFromPath('/plan/plan-0123456789ab/extra')).toBe('plan-0123456789ab');
    expect(planIdFromPath('/plans/plan-0123456789ab')).toBeNull();
    expect(planIdFromPath('/')).toBeNull();
    expect(planIdFromPath('/plan/%E0%A4%A')).toBeNull();
    expect(planPath('plan a/b')).toBe('/plan/plan%20a%2Fb');
    expect(planIdFromPath(planPath('plan a/b'))).toBe('plan a/b');
  });

  it('opens Research from a waiting card in the deck, shows the exact words and hints, and starts it with only the question', async () => {
    const h = harness({ mountDeck: mountPlanDeck });
    await h.view.start();
    h.answerQuestions();
    const layer = h.$('#plan-deck-layer');
    const research = [...layer.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === 'Research this');
    expect(research).toBeDefined();
    research!.click();
    await h.settle();
    expect(layer.hidden).toBe(true);
    expect(h.$('.plan-research__ask')).not.toBeNull();
    const input = h.$<HTMLInputElement>('.plan-research__input');
    expect(input.value).toBe('Question data-storage?');
    input.value = 'What does Pantry Pal cost for priya@example.com?';
    input.dispatchEvent(new Event('input'));
    expect(h.text('.plan-research__hints')).toContain('Pantry Pal');
    expect(h.text('.plan-research__hints')).toContain('priya@example.com');
    [...h.root.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === 'Start')!.click();
    await h.settle();
    expect(h.client.research).toHaveBeenCalledWith(PLAN, 'What does Pantry Pal cost for priya@example.com?', { kind: 'card', key: 'data-storage', question: 'Question data-storage?' });
    expect(h.text('.plan-research__chip')).toBe('Research waits for its turn behind Perkins\'s reviews');
  });

  it('orders the waiting cards: unparked as asked, then parked, the longest parked first', () => {
    const cards = [
      card('c', 3, { parkedAt: '2026-12-15T12:00:00.000Z' }),
      card('b', 2),
      card('d', 4, { parkedAt: '2026-12-15T11:00:00.000Z' }),
      card('a', 1),
      card('e', 5, { status: 'answered' }),
    ];
    expect(waitingQuestions(cards).map((question) => question.key)).toEqual(['a', 'b', 'd', 'c']);
  });
});

describe('the build in the Plan room', () => {
  const agreed = exampleDocument(PANTRY_AGREED);
  const KEYS = agreed.build!.heists.map((heist) => heist.key);
  /** GC's build view of version 3 of Pantry Pal, every heist handed over,
   * standing as `states` says (queued otherwise). */
  const buildRead = (states: Readonly<Record<string, HeistState>> = {}, planId = PLAN, approvable: boolean | undefined = false): PlanBuildJson => {
    const heists = KEYS.map((key) => {
      const state = states[key] ?? 'queued';
      return {
        key, state, requirements: [], steps: [], words: state, waitingOn: [], reason: state === 'failed' ? 'it ended without a pull request to merge' : null,
        heldBy: null, jobId: `job-${key}`, prUrl: state === 'ready-to-merge' ? `https://example.com/pantry-pal/pull/${key}` : null, revision: 3, changed: null,
      };
    });
    const count = (state: HeistState): number => heists.filter((heist) => heist.state === state).length;
    return {
      planId, revision: 3, shape: 'agreed', sha256: 'b'.repeat(64), repo: 'pantry-pal', holds: [], limits: [],
      heists: KEYS.map((key) => ({ key, title: agreed.build!.heists.find((heist) => heist.key === key)!.title, handover: states[key] === 'failed' ? 'failed' as const : 'handed-over' as const, entry: { id: `e-${key}`, state: 'admitted', job: states[key] === 'merged' ? 'merged' : null }, base: null, changes: [], moves: [] })),
      dropped: [], blueprintFile: { path: '.gru-command/plans/pantry-pal-00000000.md', current: true },
      approvals: [{ approvalId: 'v3-1', planId, revision: 3, sha256: 'b'.repeat(64), selected: KEYS, moved: [], cancelled: [], blueprintFile: true, repo: 'pantry-pal', after: null, approvedAt: 't' }],
      status: { heists, requirements: [], steps: [], summary: { total: 5, merged: count('merged'), ready: count('ready-to-merge'), failed: count('failed'), held: count('held'), started: true, unreadable: false, ...(approvable === undefined ? {} : { approvable }) }, lines: [] },
      mergedBy: 'owner', notesWaiting: [],
    };
  };
  const withAgreed = (h: ReturnType<typeof harness>): void => {
    const view = h.views.get(PLAN)!;
    h.views.set(PLAN, { ...view, plan: { ...view.plan, blueprintRevision: 3, repo: 'pantry-pal' }, blueprint: { planId: PLAN, revision: 3, createdAt: 't', format: 2, document: agreed } });
  };
  const drawing = () => {
    const drawn: BlueprintView[] = [];
    const sections = (mount: HTMLElement) => {
      mount.append(document.createElement('p'));
      return { update: (view: BlueprintView) => { drawn.push(view); }, dispose: vi.fn() };
    };
    return { drawn, parts: { sections } };
  };

  it('turns FOR YOU\'s build plan row yellow with GC\'s words when an approval leaves nothing to approve; with heists left, the row stays to approve the rest', async () => {
    const ready = { total: 5, merged: 0, ready: 0, failed: 0, held: 0, started: false, unreadable: false, approvable: true };
    const approvedOf = (keys: readonly string[]): PlanBuildApprovedJson => ({
      approval: { approvalId: 'v3-1', planId: PLAN, revision: 3, sha256: 'b'.repeat(64), selected: [...keys], moved: [], cancelled: [], blueprintFile: true, repo: 'pantry-pal', after: null, approvedAt: 't' },
      handedOver: keys.map((key) => ({ key, title: key, entryId: `e-${key}`, state: 'queued' as const })),
      cancelled: [], again: false, words: `GC queued ${keys.length} heists.`,
    });
    /** GC's build view with `keys` handed over, the rest never approved. */
    const handed = (keys: readonly string[], approvable: boolean): PlanBuildJson => {
      const read = buildRead({}, PLAN, approvable);
      return { ...read, heists: read.heists.filter((heist) => keys.includes(heist.key)), approvals: keys.length === 0 ? [] : [{ ...read.approvals[0]!, selected: [...keys] }] };
    };
    const { drawn, parts } = drawing();
    const h = harness({ blueprintParts: parts });
    withAgreed(h);
    h.views.set(PLAN, { ...h.views.get(PLAN)!, questions: [] });
    h.client.build.mockResolvedValue(handed([], true));
    await h.view.start();
    h.forYou(ownerRowsOf(boardPlanOf(h.views.get(PLAN)!, { build: ready })));
    expect(h.fyRow('build')).not.toBeNull();
    // Three of five: two are left to approve.
    h.client.approveBuild.mockResolvedValueOnce(approvedOf(KEYS.slice(0, 3)));
    h.client.build.mockResolvedValue(handed(KEYS.slice(0, 3), true));
    await drawn.at(-1)!.actions.approveBuild!({ revision: 3, sha256: 'b'.repeat(64), selected: KEYS.slice(0, 3), blueprintFile: true });
    expect([h.fyRow('build') !== null, h.fyRow('answered')]).toEqual([true, null]);
    // The rest: nothing is left (the build rules' own ticks say so before
    // it goes), and the row turns yellow with GC's words.
    h.client.approveBuild.mockResolvedValueOnce(approvedOf(KEYS.slice(3)));
    h.client.build.mockResolvedValue(handed(KEYS, false));
    await drawn.at(-1)!.actions.approveBuild!({ revision: 3, sha256: 'b'.repeat(64), selected: KEYS.slice(3), blueprintFile: true });
    expect([h.fyRow('build'), h.fyRow('answered')?.querySelector('.plan-fy__title')?.textContent]).toEqual([null, 'GC queued 2 heists.']);
  });

  it('counts what the build waits on for the end card, dots Build plan only for a heist that stopped (FOR YOU lists Approve and the merge), and says where it stands as the cards do', async () => {
    const h = harness();
    withAgreed(h);
    const states = { 'shared-list': 'merged', 'barcode-scanning': 'ready-to-merge', 'live-updates': 'failed' } as const;
    h.client.build.mockResolvedValue(buildRead(states, PLAN, true));
    await h.view.start();
    const count = (): string | undefined => h.$('.plan-doc__row--wait').dataset['count'];
    const buildDot = (): string | null => {
      const dot = h.$('#plan-tab-build .plan-road__dot');
      return dot.hidden ? null : dot.dataset['tone'] ?? null;
    };
    // Three cards, Approve, the merge and the heist that stopped. Approve and
    // the merge are FOR YOU's rows, so only the stopped heist dots Build plan
    // (owner ruling 2026-12-19, option A: what is on the band gets no dot).
    expect([count(), buildDot()]).toEqual(['6', 'wait']);
    // The server says there is nothing to approve (a stopped heist asks for
    // no approval): the strip says how the build goes.
    for (const approvable of [false, undefined] as const) {
      h.client.build.mockResolvedValue(buildRead(states, PLAN, approvable));
      h.stream().onEvent({ type: 'plan' });
      await h.settle();
      expect([count(), buildDot()], String(approvable)).toEqual(['5', 'wait']);
      const step = h.$('#plan-stage [data-step="build"]');
      expect([step.dataset['state'], step.querySelector('.plan-stage__chip')?.textContent]).toEqual(['going', '1 of 5 merged']);
    }
    // Only a merge waits: FOR YOU's, no dot.
    h.client.build.mockResolvedValue(buildRead({ 'barcode-scanning': 'ready-to-merge' }, PLAN, false));
    h.stream().onEvent({ type: 'plan' });
    await h.settle();
    expect([count(), buildDot()]).toEqual(['4', null]);
    // All merged: nothing of the build waits, and the strip says so.
    h.client.build.mockResolvedValue(buildRead(Object.fromEntries(KEYS.map((key) => [key, 'merged' as const]))));
    h.stream().onEvent({ type: 'plan' });
    await h.settle();
    expect([count(), buildDot()]).toEqual(['3', null]);
    expect(h.$('#plan-stage [data-step="build"] .plan-stage__chip').textContent).toBe('all 5 merged');
  });

  it('says on the end card and in FOR YOU that the draft waits to be agreed, with the way there, only while GC says it can be (#808)', async () => {
    const h = harness();
    withAgreed(h);
    const view = h.views.get(PLAN)!;
    h.views.set(PLAN, { ...view, questions: [], blueprint: { planId: PLAN, revision: 3, createdAt: '2026-12-21T09:00:00.000Z', format: 2, document: { ...agreed, shape: 'drafting' } } });
    // Nothing handed over yet; the draft as GC's build view says it, its
    // summary's `agreeable` the same answer as `agree.ready` (#808 A3).
    const fresh = buildRead({}, PLAN, false);
    const draft = (agree: PlanBuildJson['agree']): PlanBuildJson => ({
      ...fresh,
      shape: 'drafting',
      approvals: [],
      heists: fresh.heists.map((heist) => ({ ...heist, handover: 'new' as const, entry: null })),
      status: {
        ...fresh.status!,
        heists: fresh.status!.heists.map((heist) => ({ ...heist, state: 'planned' as const, jobId: null })),
        summary: { ...fresh.status!.summary, started: false, approvable: false, ...(agree === undefined ? {} : { agreeable: agree?.ready === true }) },
      },
      ...(agree === undefined ? {} : { agree }),
    });
    /** GC's build view, and BUILD's snapshot that carries its summary: the
     * row is made from the snapshot, for every plan, never by the page. */
    const gcSays = async (read: PlanBuildJson): Promise<void> => {
      h.client.build.mockResolvedValue(read);
      h.stream().onEvent({ type: 'plan' });
      await h.settle();
      h.view.setOwnerRows(ownerRowsOf(boardPlanOf(h.views.get(PLAN)!, { build: read.status!.summary })));
    };
    h.client.build.mockResolvedValue(draft({ ready: true, words: null }));
    await h.view.start();
    // The build view alone makes no row: FOR YOU reads BUILD's rows.
    h.forYou();
    expect(h.fyRow('agree')).toBeNull();
    await gcSays(draft({ ready: true, words: null }));
    // FOR YOU: one green row, counted, its button opening the build plan.
    const row = h.fyRow('agree');
    expect([row?.dataset['tone'], row?.querySelector('.plan-fy__kind')?.textContent, row?.querySelector('.plan-fy__title')?.textContent, row?.querySelector('.plan-fy__act')?.getAttribute('aria-label')])
      .toEqual(['ready', 'Blueprint', 'The Blueprint for Pantry Pal waits for you to agree it', 'Open the build plan']);
    expect([h.forYouRoot.dataset['count'], h.text('#plan-fy-headline')]).toEqual(['1', '1 thing waits on you in Pantry Pal']);
    expect(h.counts.at(-1)?.byPlan.get(PLAN)).toBe(1);
    // The end card names it, with the way there: Agree, focused.
    h.$<HTMLButtonElement>('#plan-tab-build').click();
    h.$<HTMLButtonElement>('#plan-chapter-next').click();
    expect([h.text('#plan-end-waiting'), h.$('#plan-end-waiting').dataset['tone']]).toEqual(['The Blueprint waits for you to agree it.Go to Agree', 'wait']);
    h.$<HTMLButtonElement>('#plan-end-waiting button').click();
    expect([h.$('#plan-chapter-end').hidden, (document.activeElement as HTMLElement).textContent]).toEqual([true, 'Agree the Blueprint']);
    // GC's view of another version says nothing of this one: version 4 on
    // screen, the build view still version 3's (its read not in yet, or
    // failed), which can be agreed. The end card does not name version 3's
    // agreement as this one's.
    const three = h.views.get(PLAN)!;
    h.views.set(PLAN, { ...three, plan: { ...three.plan, blueprintRevision: 4 }, blueprint: { ...three.blueprint!, revision: 4 } as PlanViewJson['blueprint'] });
    h.stream().onEvent({ type: 'plan' });
    await h.settle();
    h.view.setOwnerRows([]);
    h.$<HTMLButtonElement>('#plan-chapter-next').click();
    expect(h.text('#plan-end-waiting')).toBe(`Nothing waits on you. ${PLANNER_NAME} carries on with the plan as it is.`);
    expect(h.$('#plan-end-waiting [data-focus="agree"]')).toBeNull();
    h.views.set(PLAN, three);
    await gcSays(draft({ ready: true, words: null }));
    // A board open does not hold the agreement: the end card names both,
    // each with its way there (the board itself says to agree first).
    const board: PlanViewQuestionJson = {
      ...card('board-layout', 1),
      card: {
        kind: 'options', question: 'How should the pantry look?', context: 'Look.', tag: null,
        options: [{ id: 'list', label: 'A list', consequence: 'One row each.' }, { id: 'grid', label: 'A grid', consequence: 'Cards.' }],
        recommendedOption: 'list', recommendation: 'A list.', keep: null, board: { releases: [] },
      },
    };
    h.views.set(PLAN, { ...h.views.get(PLAN)!, questions: [board] });
    await gcSays(draft({ ready: true, words: null }));
    expect([h.fyRow('board') !== null, h.fyRow('agree') !== null, h.forYouRoot.dataset['count'], h.counts.at(-1)?.byPlan.get(PLAN)]).toEqual([true, true, '2', 2]);
    h.$<HTMLButtonElement>('#plan-chapter-next').click();
    expect(h.text('#plan-end-waiting')).toBe('1 question waits on you: How should the pantry look?Answer the deckThe Blueprint waits for you to agree it.Go to Agree');
    h.$<HTMLButtonElement>('#plan-end-waiting [data-focus="agree"]').click();
    expect((document.activeElement as HTMLElement).textContent).toBe('Agree the Blueprint');
    h.views.set(PLAN, { ...h.views.get(PLAN)!, questions: [] });

    // GC says it can't be agreed yet: nothing waits on the owner there.
    await gcSays(draft({ ready: false, words: 'Margo has not closed your note N1 on R1 yet.' }));
    expect([h.fyRow('agree'), h.forYouRoot.dataset['count'], h.counts.at(-1)?.byPlan.get(PLAN)]).toEqual([null, '0', undefined]);
    h.$<HTMLButtonElement>('#plan-chapter-next').click();
    expect(h.text('#plan-end-waiting')).toBe(`Nothing waits on you. ${PLANNER_NAME} carries on with the plan as it is.`);
    // A GC from before the press sends no agree and no agreeable: as before.
    await gcSays(draft(undefined));
    expect([h.fyRow('agree'), h.text('#plan-end-waiting')]).toEqual([null, `Nothing waits on you. ${PLANNER_NAME} carries on with the plan as it is.`]);
    // Agreed: the row goes.
    h.views.set(PLAN, { ...h.views.get(PLAN)!, blueprint: { planId: PLAN, revision: 3, createdAt: 't', format: 2, document: agreed } });
    await gcSays({ ...draft(null), shape: 'agreed' });
    expect(h.fyRow('agree')).toBeNull();
  });

  it('a draft held only by an answer Margo owes and is not drawing: the Agree box and the end card say what the retry row says, each with the way to Ask her again (#808 A6)', async () => {
    const h = harness();
    withAgreed(h);
    const view = h.views.get(PLAN)!;
    h.views.set(PLAN, { ...view, questions: [], blueprint: { planId: PLAN, revision: 3, createdAt: '2026-12-21T09:00:00.000Z', format: 2, document: { ...agreed, shape: 'drafting' } } });
    // GC's view of the draft: an answer given since holds it, and GC owes
    // Margo that answer (`answersOnlyMargoDraws`); her turns ended without
    // writing the Blueprint again, and no wake is armed.
    const since = 'Version 3 of Pantry Pal was drawn before your answer to “How do you two sign in?”: agree the next version Margo writes from it.';
    const fresh = buildRead({}, PLAN, false);
    const held: PlanBuildJson = {
      ...fresh,
      shape: 'drafting',
      approvals: [],
      heists: fresh.heists.map((heist) => ({ ...heist, handover: 'new' as const, entry: null })),
      status: {
        ...fresh.status!,
        heists: fresh.status!.heists.map((heist) => ({ ...heist, state: 'planned' as const, jobId: null })),
        summary: { ...fresh.status!.summary, started: false, approvable: false, agreeable: false },
      },
      agree: { ready: false, words: since },
    };
    h.client.build.mockResolvedValue(held);
    h.client.messages.mockResolvedValue({ messages: [], turn: { state: 'idle', partial: '' }, owed: 0, owedAnswers: 1 });
    await h.view.start();
    const owes = `${PLANNER_NAME} has not drawn your last answer into the plan yet.`;
    expect([h.$('#plan-retry').hidden, h.text('.plan-talk__retry-text'), h.$('#plan-retry button').hidden]).toEqual([false, owes, false]);
    // The Agree box: why, in GC's words, then why no next version comes,
    // and the way to Ask her again.
    h.$<HTMLButtonElement>('#plan-tab-build').click();
    expect(h.text('#plan-build #plan-waves-wait')).toBe(`${since} ${owes}`);
    expect(h.$('#plan-build .plan-waves__agree-go').getAttribute('aria-disabled')).toBe('true');
    h.$<HTMLButtonElement>('#plan-build .plan-waves__to-margo').click();
    expect((document.activeElement as HTMLElement).textContent).toBe('Ask her again');
    // The end card: not "Nothing waits on you", but the retry row's fact.
    h.$<HTMLButtonElement>('#plan-tab-build').click();
    h.$<HTMLButtonElement>('#plan-chapter-next').click();
    expect([h.text('#plan-end-waiting'), h.$('#plan-end-waiting').dataset['tone']]).toEqual([`${owes}Go to ${PLANNER_NAME}`, 'wait']);
    h.$<HTMLButtonElement>('#plan-end-waiting [data-focus="end:ask-again"]').click();
    expect((document.activeElement as HTMLElement).textContent).toBe('Ask her again');
    // She is asked again and works: the box waits on her turn, and the end
    // card no longer says the row's words.
    h.client.messages.mockResolvedValue({ messages: [], turn: { state: 'thinking', partial: '' }, owed: 0, owedAnswers: 1 });
    h.stream().onEvent({ type: 'turn', state: 'thinking', partial: '' });
    await h.settle();
    expect([h.$('#plan-retry').hidden, h.$('#plan-build .plan-waves__to-margo')]).toEqual([true, null]);
    expect(h.text('#plan-build #plan-waves-wait')).toBe('Margo is working on the plan. Agree once she has finished, so what you agree is what you read.');
    h.$<HTMLButtonElement>('#plan-tab-build').click();
    h.$<HTMLButtonElement>('#plan-chapter-next').click();
    expect(h.text('#plan-end-waiting')).toBe(`Nothing waits on you. ${PLANNER_NAME} carries on with the plan as it is.`);
  });

  it('names on the end card what the build waits on before any heist is handed over; once one is, the standing band says it and the last stop has no Finish; with no repository it says why it cannot be approved', async () => {
    const h = harness();
    withAgreed(h);
    h.views.set(PLAN, { ...h.views.get(PLAN)!, questions: [] });
    // Nothing handed over yet, the build plan ready: Approve is the one thing.
    const fresh = buildRead({}, PLAN, true);
    h.client.build.mockResolvedValue({
      ...fresh,
      approvals: [],
      heists: fresh.heists.map((heist) => ({ ...heist, handover: 'new' as const, entry: null })),
      status: { ...fresh.status!, heists: fresh.status!.heists.map((heist) => ({ ...heist, state: 'planned' as const, jobId: null })), summary: { ...fresh.status!.summary, started: false } },
    });
    await h.view.start();
    h.$<HTMLButtonElement>('#plan-tab-build').click();
    expect(h.text('#plan-chapter-next')).toBe('Finish ›');
    h.$<HTMLButtonElement>('#plan-chapter-next').click();
    // Approve is the one thing: named, with Go to Approve.
    expect(h.text('#plan-end-waiting')).toBe('Approve the build plan.Go to Approve');
    h.$<HTMLButtonElement>('#plan-end-waiting button').click();
    expect([h.$('#plan-chapter-end').hidden, (document.activeElement as HTMLElement).textContent]).toEqual([true, 'Approve']);
    // A pull request to merge and a heist that stopped: the band says how
    // the build goes, a coral count for what stopped (FOR YOU lists what
    // waits), and the last stop has Back and no Finish.
    h.client.build.mockResolvedValue(buildRead({ 'shared-list': 'merged', 'barcode-scanning': 'ready-to-merge', 'live-updates': 'failed' }, PLAN, false));
    h.stream().onEvent({ type: 'plan' });
    await h.settle();
    expect([h.text('.plan-standing__title'), h.text('#plan-standing-says'), h.text('#plan-standing-stopped')]).toEqual(['Being built', '1 of 5 merged.', '1 stopped']);
    h.$<HTMLButtonElement>('#plan-reader-toggle').click();
    h.$<HTMLButtonElement>('#plan-tab-build').click();
    expect([h.$('#plan-chapter-next').hidden, h.$('#plan-chapter-back').hidden, h.text('#plan-chapter-pos')]).toEqual([true, false, '6 of 6']);
    h.$<HTMLButtonElement>('#plan-chapter-next').click();
    expect(h.$('#plan-chapter-end').hidden).toBe(true);
    document.body.replaceChildren();

    // No repository, and GC creates none: the build's row says why.
    const bare = harness();
    withAgreed(bare);
    bare.views.set(PLAN, { ...bare.views.get(PLAN)!, plan: { ...bare.views.get(PLAN)!.plan, repo: null }, questions: [] });
    const unapproved = buildRead({}, PLAN, false);
    bare.client.build.mockResolvedValue({ ...unapproved, repo: null, approvals: [], status: { ...unapproved.status!, summary: { ...unapproved.status!.summary, started: false, merged: 0 } } });
    await bare.view.start();
    bare.$<HTMLButtonElement>('#plan-tab-build').click();
    bare.$<HTMLButtonElement>('#plan-chapter-next').click();
    expect(bare.text('#plan-end-build')).toContain('Pantry Pal has no repository yet, so its build can\'t start.');
  });

  it('says ready in Where this stands and FOR YOU by one shared answer over the states of a build', async () => {
    const h = harness();
    withAgreed(h);
    const base = h.views.get(PLAN)!;
    h.views.set(PLAN, { ...base, questions: [] });
    const view = h.views.get(PLAN)!;
    if (view.blueprint?.format !== 2) throw new Error('expected an agreed document');
    const doc = view.blueprint.document as typeof agreed;
    await h.view.start();
    const handoverWords = ['new', 'handed-over', 'changed', 'started', 'failed'] as const;
    const attempt = async (handovers: Readonly<Record<string, typeof handoverWords[number]>>, options: {
      readonly repo?: string | null; readonly holds?: readonly { readonly key: string; readonly reason: 'waiting' | 'newer'; readonly steps: readonly { readonly id: string; readonly title: string }[]; readonly wholePlan: boolean; readonly heists: readonly string[] }[];
      readonly limits?: readonly { readonly kind: 'answers' | 'plan' | 'heist' | 'blueprint' | 'approval'; readonly heists: readonly string[]; readonly words: string }[];
      readonly dropped?: readonly { readonly key: string; readonly title: string; readonly entryId: string; readonly started: boolean; readonly moves: readonly string[]; readonly sameWork: readonly string[]; readonly takeOut: boolean }[];
    } = {}): Promise<void> => {
      const repo = options.repo === undefined ? 'pantry-pal' : options.repo;
      const holds = options.holds ?? [];
      const limits = options.limits ?? [];
      const dropped = options.dropped ?? [];
      const heists = doc.build!.heists.map((heist) => {
        const handover = handovers[heist.key] ?? 'handed-over';
        return { key: heist.key, title: heist.title, handover, entry: handover === 'new' ? null : { id: `e-${heist.key}`, state: 'admitted' as const, job: null }, base: null, changes: [], moves: [] };
      });
      const approvals = [{ approvalId: 'v3-1', planId: PLAN, revision: 3, sha256: 'b'.repeat(64), selected: KEYS, moved: [], cancelled: [], blueprintFile: true, repo: 'pantry-pal', after: null, approvedAt: 't' }];
      const viewFacts = { heists, dropped, holds, limits, approvals };
      const expected = approvableNow(doc, { ...viewFacts, repo });
      const read = buildRead({}, PLAN, expected);
      const summary: BuildSummary = { ...read.status!.summary, started: true, approvable: expected };
      const build: PlanBuildJson = {
        ...read, repo, holds, limits, dropped,
        heists: heists.map((heist) => ({ key: heist.key, title: heist.title, handover: heist.handover as never, entry: heist.entry, base: null, changes: [], moves: [] })),
        approvals, status: { ...read.status!, summary },
      };
      h.client.build.mockResolvedValue(build);
      h.stream().onEvent({ type: 'plan' });
      await h.settle();
      const stage = h.$('#plan-stage [data-step="build"] .plan-stage__chip').textContent;
      const boardPlan: PlanBoardView = { id: PLAN, name: 'Pantry Pal', blueprintRevision: 3, shape: 'agreed', openQuestions: 0, oldestWaitingAt: null, updatedAt: 't', build: summary };
      const boardRow = ownerPlanRows([boardPlan]).some((row) => row.reason === 'build');
      const where = JSON.stringify({ handovers, repo, holds, limits, dropped, expected });
      expect([boardRow, stage === 'ready for you'], where).toEqual([expected, expected]);
    };
    // Every pair of handovers for two heists, with and without a repository.
    for (const first of handoverWords) {
      for (const second of handoverWords) {
        for (const repo of ['pantry-pal', null] as const) {
          await attempt({ 'shared-list': first, 'barcode-scanning': second }, { repo });
        }
      }
    }
    const allDone = Object.fromEntries(KEYS.map((key) => [key, 'handed-over' as const]));
    await attempt(allDone); // nothing left to approve
    await attempt({ ...allDone, 'shared-list': 'failed' }); // one heist stopped
    await attempt({ ...allDone, 'shared-list': 'failed' }, { repo: null }); // no repository
    const held = { key: 'data-storage', reason: 'waiting' as const, steps: [], wholePlan: true, heists: KEYS };
    await attempt(allDone, { holds: [held] }); // the whole plan held
    await attempt({}, { holds: [held] });
    await attempt({}, { limits: [{ kind: 'plan', heists: KEYS, words: 'The plan is too long.' }] });
    await attempt(allDone, { dropped: [{ key: 'sync', title: 'Sync', entryId: 'e9', started: false, moves: [], sameWork: [], takeOut: false }] });
    await attempt(allDone, { dropped: [{ key: 'sync', title: 'Sync', entryId: 'e9', started: true, moves: [], sameWork: [], takeOut: false }] });
  });

  it('calls no one to the copy of the Blueprint when it is all that is left: the build plan offers it quietly', async () => {
    const h = harness();
    withAgreed(h);
    const read = buildRead();
    h.client.build.mockResolvedValue({ ...read, blueprintFile: { ...read.blueprintFile, current: false } });
    await h.view.start();
    expect(h.$('.plan-doc__row--wait').dataset['count']).toBe('3');
    expect(h.$('#plan-stage [data-step="build"] .plan-stage__chip').textContent).toBe('0 of 5 merged');
  });

  it('draws only the shown plan\'s build, never one kept from another plan', async () => {
    const { drawn, parts } = drawing();
    const h = harness({ blueprintParts: parts });
    withAgreed(h);
    // A build view that is not the shown plan's is not drawn.
    h.client.build.mockResolvedValueOnce(buildRead({}, OTHER));
    await h.view.start();
    expect(drawn.at(-1)!.build).toBeNull();
    expect(h.$('.plan-doc__row--wait').dataset['count']).toBe('3');
    // Read, then away and back with a read of it that fails: not the one from before.
    h.client.build.mockResolvedValueOnce(buildRead());
    h.stream().onEvent({ type: 'plan' });
    await h.settle();
    expect(drawn.at(-1)!.build?.planId).toBe(PLAN);
    h.client.build.mockRejectedValueOnce(new PlanClientError('plan_unreachable', 'GC did not answer'));
    await h.view.show(OTHER);
    h.client.build.mockRejectedValueOnce(new PlanClientError('plan_unreachable', 'GC did not answer'));
    await h.view.show(PLAN);
    expect([drawn.at(-1)!.build, drawn.at(-1)!.buildError]).toEqual([null, 'GC did not answer. Check the connection and try again.']);
  });

  it('says a 500 fallback for GET /build in plain words, with no status code', async () => {
    const { drawn, parts } = drawing();
    const h = harness({ blueprintParts: parts });
    withAgreed(h);
    h.client.build.mockRejectedValueOnce(new PlanClientError('plan_failed', 'The request failed (500).', 500));
    await h.view.start();
    expect(drawn.at(-1)!.buildError).toBe('GC did not answer. Check the connection and try again.');
  });

  it('shows the plan when only its build could not be read, says so, and reads it again on Try again', async () => {
    const { drawn, parts } = drawing();
    const h = harness({ blueprintParts: parts });
    withAgreed(h);
    h.client.build.mockRejectedValueOnce(new PlanClientError('plan_failed', 'GC could not read the build ledger.', 500));
    await h.view.start();
    expect([h.text('#plan-turn'), drawn.at(-1)!.blueprint?.revision, drawn.at(-1)!.buildError]).toEqual(['ready', 3, 'GC had a problem. Try again.']);
    h.client.build.mockResolvedValueOnce(buildRead());
    const reads = h.client.build.mock.calls.length;
    drawn.at(-1)!.actions.readBuildAgain!();
    await h.settle();
    expect(h.client.build.mock.calls.length).toBe(reads + 1);
    expect([drawn.at(-1)!.build?.planId, drawn.at(-1)!.buildError]).toEqual([PLAN, null]);
  });

  const BUILD_NOT_SHOWN = 'The plan could not be shown. The build plan has a part the page cannot draw. Reload the page, or tell Gru if it keeps happening.';
  /** Version 3 agreed and drawn, with a build plan stand-in that throws on
   * every draw from then on (as her turn changes, the build plan is told). */
  const buildBreaks = async () => {
    let broken = false;
    const sections = (mount: HTMLElement) => ({ update: () => { mount.textContent = 'the sections'; }, dispose: () => undefined });
    const build = () => ({
      update: () => { if (broken) throw new Error('The build plan has a part the page cannot draw'); },
      dispose: () => undefined,
    });
    const h = harness({ blueprintParts: { sections, build } });
    withAgreed(h);
    h.client.build.mockResolvedValue(buildRead());
    await h.view.start();
    broken = true;
    return h;
  };

  it('says a build plan it cannot draw as her turn changes could not be shown, keeps the stream, and clears her bubble when her reply is read', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const h = await buildBreaks();
    // Her turn starts: the build plan is told, and cannot be drawn. The
    // stream's handler never throws (a throw there reads as a lost connection).
    h.stream().onEvent({ type: 'turn', state: 'thinking', partial: '' });
    expect(h.text('.plan-room__notice')).toBe(BUILD_NOT_SHOWN);
    expect(logged).toHaveBeenCalledTimes(1);
    expect([h.$('#plan-live').hidden, h.text('#plan-live')]).toEqual([false, `${PLANNER_NAME} is thinking…`]);
    h.stream().onEvent({ type: 'delta', text: 'Here is my answer.' });
    expect(h.text('#plan-live')).toBe('Here is my answer.still thinking…');
    // Her turn ends and the read brings her reply: the bubble goes, though
    // the build plan still cannot be drawn.
    h.conversations.get(PLAN)!.push(msg(4, 'planner', 'Here is my answer.'));
    h.stream().onEvent({ type: 'turn', state: 'idle', partial: '' });
    await h.settle();
    expect(h.$('#plan-live').hidden).toBe(true);
    expect(h.said().at(-1)).toBe('Here is my answer.');
    expect(h.streams).toHaveLength(1);
    expect(h.stream().signal.aborted).toBe(false);
    h.view.stop();
  });

  it('never says "Not sent" for a message that went when the build plan cannot be drawn as her turn starts', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const h = await buildBreaks();
    const input = h.$<HTMLTextAreaElement>('#plan-input');
    input.value = 'We keep buying doubles';
    h.$<HTMLFormElement>('#plan-compose').requestSubmit();
    await h.settle();
    expect(h.client.say).toHaveBeenCalledWith(PLAN, 'We keep buying doubles');
    expect([input.value, h.text('.plan-talk__status'), h.text('.plan-room__notice')]).toEqual(['', '', BUILD_NOT_SHOWN]);
    expect([h.$('#plan-live').hidden, h.text('#plan-live')]).toEqual([false, `${PLANNER_NAME} is thinking…`]);
    h.view.stop();
  });

  it('tells the build plan when Margo is working, so Approve waits for her', async () => {
    const { drawn, parts } = drawing();
    const h = harness({ blueprintParts: parts });
    h.client.messages.mockResolvedValueOnce({ messages: [], turn: { state: 'thinking', partial: '' }, owed: 0, owedAnswers: 0 });
    await h.view.start();
    expect(drawn.at(-1)!.turn).toBe('thinking');
  });

  /** GC's build view with `held` heists held on a plan conflict. */
  const withConflictHeld = (read: PlanBuildJson, held: readonly string[]): PlanBuildJson => ({
    ...read,
    status: { ...read.status!, heists: read.status!.heists.map((heist) => (held.includes(heist.key) ? { ...heist, state: 'held' as const, conflictHeld: true as const } : heist)) },
  });
  const dialog = (): HTMLElement | null => document.querySelector<HTMLElement>('.gru-modal__card');

  it('Archive: a secondary button on a plan not archived, whose confirm says what archiving does now; only its confirm archives, and the page then shows the plan archived', async () => {
    const native = vi.spyOn(window, 'confirm');
    const h = harness();
    withAgreed(h);
    // Three cards wait; one heist is merged, three are being built, one is
    // held on a plan conflict.
    h.client.build.mockResolvedValue(withConflictHeld(buildRead({ 'shared-list': 'merged', 'barcode-scanning': 'working', 'live-updates': 'ready-to-merge' }), ['quick-add']));
    await h.view.start();
    const button = h.$<HTMLButtonElement>('#plan-archive-open');
    expect(h.$('#plan-archive').hidden).toBe(false);
    expect([button.textContent, button.className]).toEqual(['Archive plan', 'pp-btn pp-btn--secondary plan-archive__btn']);
    // It stands at the right of the header's second row, before Challenge
    // it (owner ruling 2026-12-19, look C), not as the page's main action.
    const row = h.$('.plan-doc__row--version');
    expect([row.contains(button), row.contains(h.$('#plan-challenge-go'))]).toEqual([true, true]);
    expect(button.compareDocumentPosition(h.$('#plan-challenge-go')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(h.$('#plan-standing-done').hidden).toBe(true);

    button.click();
    const card = dialog()!;
    expect(card.querySelector('.gru-modal__title')?.textContent).toBe('Archive Pantry Pal?');
    expect(card.querySelector('.gru-modal__text')?.textContent).toBe(`This closes Pantry Pal for good: it takes no more changes, ${PLANNER_NAME} stops working on it, and it leaves PLANS.`);
    expect([...card.querySelectorAll('.gru-modal__point')].map((point) => point.textContent)).toEqual([
      '3 cards still waiting stay unanswered.',
      '3 heists still being built keep going.',
      '1 heist held on a plan conflict is binned: its minion stops, and it is not merged.',
    ]);
    expect([card.querySelector('.gru-modal__confirm')?.textContent, card.querySelector('.gru-modal__cancel')?.textContent]).toEqual(['Archive it', 'Keep it open']);
    // Keep it open: nothing is archived.
    card.querySelector<HTMLButtonElement>('.gru-modal__cancel')!.click();
    await h.settle();
    expect(h.client.archive).not.toHaveBeenCalled();
    expect(h.$('#plan-archive').hidden).toBe(false);

    button.focus();
    button.click();
    dialog()!.querySelector<HTMLButtonElement>('.gru-modal__confirm')!.click();
    await h.settle();
    expect(h.client.archive).toHaveBeenCalledWith(PLAN);
    expect(native).not.toHaveBeenCalled();
    // Archived, as the page shows an archived plan: the notice, the chip, a
    // composer that takes nothing, open cards listed without coral, no Archive.
    expect(h.$('.plan-room__notice').hidden).toBe(false);
    expect(h.text('.plan-room__notice')).toBe('This plan is archived: it is kept as it was and takes no more changes.');
    expect(h.text('#plan-turn')).toBe('archived');
    expect(h.$<HTMLButtonElement>('#plan-send').disabled).toBe(true);
    expect(h.$('#plan-archive').hidden).toBe(true);
    // The focus stays in the pane the button stood in.
    expect(document.activeElement).toBe(h.$('#plan-doc'));
  });

  it('says on the standing band once every heist is merged that the plan is done and stays open, with no second Archive: the header\'s Archive plan is the one; it archives nothing by itself and goes with the archive', async () => {
    const h = harness();
    withAgreed(h);
    const allMerged = buildRead(Object.fromEntries(KEYS.map((key) => [key, 'merged' as const])));
    h.client.build.mockResolvedValue(buildRead({ 'shared-list': 'merged' }));
    await h.view.start();
    expect(h.$('#plan-standing-done').hidden).toBe(true);
    h.client.build.mockResolvedValue(allMerged);
    h.stream().onEvent({ type: 'plan' });
    await h.settle();
    const done = h.$('#plan-standing-done');
    // A done plan leaves PLANS by itself (lead 2026-12-20): the band says
    // it is done and open to change, never "take it off PLANS".
    expect([done.hidden, done.textContent]).toEqual([false, 'All 5 heists are merged, so the plan is done. It stays open: Change the plan reopens it.']);
    expect([h.text('.plan-standing__title'), h.$('#plan-standing-says').hidden]).toEqual(['Built', true]);
    expect(h.$('#plan-standing').contains(done)).toBe(true);
    expect(h.$('#plan-stage [data-step="build"] .plan-stage__chip').textContent).toBe('all 5 merged');
    // One Archive: the header's, where it always is; none on the band.
    const archive = h.$<HTMLButtonElement>('#plan-archive-open');
    expect([h.$('#plan-archive').hidden, archive.textContent]).toEqual([false, 'Archive plan']);
    expect([...h.$('#plan-standing').querySelectorAll('button')].map((button) => button.textContent)).toEqual(['Go to Approve', 'Read the Blueprint', 'Change the plan']);
    // No end card to say it again: the last stop has no Finish.
    h.$<HTMLButtonElement>('#plan-reader-toggle').click();
    expect(h.$('#plan-chapter-next').hidden).toBe(true);
    // Not a FOR YOU row: nothing more waits on the owner.
    expect(h.$('.plan-doc__row--wait').dataset['count']).toBe('3');
    expect(h.client.archive).not.toHaveBeenCalled();

    archive.focus();
    archive.click();
    expect([...dialog()!.querySelectorAll('.gru-modal__point')].map((point) => point.textContent)).toEqual(['3 cards still waiting stay unanswered.']);
    dialog()!.querySelector<HTMLButtonElement>('.gru-modal__confirm')!.click();
    await h.settle();
    expect([h.$('#plan-archive').hidden, h.$('#plan-standing').hidden]).toEqual([true, true]);
    // The focus stays in the pane the button stood in.
    expect(document.activeElement).toBe(h.$('#plan-doc'));
  });

  it('says GC\'s words in the notice when the archive is refused, and leaves the plan open with Archive pressable again', async () => {
    const h = harness();
    withAgreed(h);
    h.client.build.mockResolvedValue(buildRead());
    await h.view.start();
    const refused = gate<never>();
    h.client.archive.mockReturnValueOnce(refused.promise);
    h.$<HTMLButtonElement>('#plan-archive-open').focus();
    h.$<HTMLButtonElement>('#plan-archive-open').click();
    dialog()!.querySelector<HTMLButtonElement>('.gru-modal__confirm')!.click();
    await h.settle();
    // While it is sent, a second press sends nothing.
    expect(h.$<HTMLButtonElement>('#plan-archive-open').disabled).toBe(true);
    // A browser drops the focus from a button that turns disabled, to the
    // page; happy-dom keeps it there, and blurs no disabled button.
    expect(document.activeElement).toBe(h.$('#plan-archive-open'));
    const away = document.createElement('input');
    document.body.append(away);
    away.focus();
    away.remove();
    expect(document.activeElement).toBe(document.body);
    refused.fail(new PlanClientError('plan_not_found', `no plan "${PLAN}"; GET /api/plans lists them`, 404));
    await h.settle();
    expect(h.text('.plan-room__notice')).toBe(`Pantry Pal was not archived. no plan "${PLAN}"; GET /api/plans lists them`);
    expect(h.$('.plan-room__notice').hidden).toBe(false);
    expect([h.$('#plan-archive').hidden, h.$<HTMLButtonElement>('#plan-archive-open').disabled]).toEqual([false, false]);
    expect(h.text('#plan-turn')).toBe('ready');
    // Archive has the focus again, to try again or move on from (review
    // 2026-12-19, planui #2).
    expect(document.activeElement).toBe(h.$('#plan-archive-open'));
  });

  it('has no Archive on a plan already archived', async () => {
    const h = harness();
    const view = h.views.get(PLAN)!;
    h.views.set(PLAN, { ...view, plan: { ...view.plan, status: 'archived' } });
    await h.view.start();
    expect(h.$('#plan-archive').hidden).toBe(true);
  });

  it('words Archive\'s confirm and offer by what the page holds: one or many, nothing, or a build GC can\'t read', () => {
    const view = { ...harness().views.get(PLAN)!, questions: [card('only', 1)] };
    expect(archiveWords('Pantry Pal', archiveEffects(view, null, null)).points).toEqual(['1 card still waiting stays unanswered.']);
    const one = withConflictHeld(buildRead({ 'shared-list': 'working', 'barcode-scanning': 'merged', 'quick-add': 'merged', 'live-updates': 'failed', 'offline-ticks': 'merged' }), ['offline-ticks', 'live-updates']);
    // A conflict-held heist counts once, as held, whatever its state reads.
    expect(archiveEffects({ ...view, questions: [] }, one, null)).toEqual({ cardsWaiting: 0, building: 1, conflictHeld: 2, buildUnknown: false });
    expect(archiveWords('Pantry Pal', { cardsWaiting: 0, building: 1, conflictHeld: 2, buildUnknown: false }).points).toEqual([
      '1 heist still being built keeps going.',
      '2 heists held on a plan conflict are binned: their minions stop, and they are not merged.',
    ]);
    expect(archiveWords('Pantry Pal', { cardsWaiting: 0, building: 0, conflictHeld: 0, buildUnknown: false }).points).toEqual([]);
    expect(archiveEffects({ ...view, questions: [] }, null, 'GC did not answer. Check the connection and try again.').buildUnknown).toBe(true);
    // The build view read before, kept when its last read failed: its heists
    // may have moved since, so none is counted; the confirm says only that
    // GC can't tell (review 2026-12-19, planui #5).
    const stale = archiveEffects({ ...view, questions: [] }, one, 'GC did not answer. Check the connection and try again.');
    expect(stale).toEqual({ cardsWaiting: 0, building: 0, conflictHeld: 0, buildUnknown: true });
    expect(archiveWords('Pantry Pal', stale).points).toEqual(['GC can\'t tell how its build stands right now: heists being built keep going, and any held on a plan conflict are binned.']);
    const unreadable = buildRead();
    const unknown = archiveEffects(view, { ...unreadable, status: { ...unreadable.status!, summary: { ...unreadable.status!.summary, unreadable: true } } }, null);
    expect(unknown).toEqual({ cardsWaiting: 1, building: 0, conflictHeld: 0, buildUnknown: true });
    expect(archiveWords('Pantry Pal', unknown).points.at(-1)).toBe('GC can\'t tell how its build stands right now: heists being built keep going, and any held on a plan conflict are binned.');
    expect(() => archiveEffects(view, buildRead({}, OTHER), null)).toThrow(`archiveEffects: the build view is plan "${OTHER}"'s, not "${PLAN}"'s`);
    const summaryOf = (total: number, merged: number, unreadable = false): BuildSummary => ({ total, merged, ready: 0, failed: 0, held: 0, started: true, unreadable });
    expect(allMergedOffer(summaryOf(1, 1))).toBe('Its one heist is merged, so the plan is done. It stays open: Change the plan reopens it.');
    expect([allMergedOffer(summaryOf(5, 4)), allMergedOffer(summaryOf(0, 0)), allMergedOffer(summaryOf(5, 5, true)), allMergedOffer(null)]).toEqual([null, null, null, null]);
  });

  describe('the standing band (owner 2026-12-20)', () => {
    const road = (h: ReturnType<typeof harness>): boolean => h.$('#plan-road').hidden;
    const toggle = (h: ReturnType<typeof harness>): HTMLButtonElement => h.$<HTMLButtonElement>('#plan-reader-toggle');
    const event = async (h: ReturnType<typeof harness>, read: PlanBuildJson): Promise<void> => {
      h.client.build.mockResolvedValue(read);
      h.stream().onEvent({ type: 'plan' });
      await h.settle();
    };

    it('says Plan approved once a build plan is approved and nothing has started, and folds the Blueprint under it to the build plan', async () => {
      const h = harness();
      withAgreed(h);
      h.client.build.mockResolvedValue(buildRead());
      await h.view.start();
      const band = h.$('#plan-standing');
      // A labelled region at the top of the Blueprint pane, before its header.
      expect([band.hidden, band.getAttribute('role'), band.getAttribute('aria-labelledby'), band.dataset['tone']]).toEqual([false, 'region', 'plan-standing-head', 'done']);
      expect(band.nextElementSibling).toBe(h.$('.plan-doc__head'));
      expect([h.text('#plan-standing-head'), h.text('#plan-standing-says')]).toEqual(['Plan approved · version 3', '5 heists are with the minions. Nothing has started yet.']);
      expect([h.$('#plan-standing-stopped').hidden, h.$('#plan-standing-approve').hidden, h.$('#plan-standing-changing').hidden, h.$('#plan-standing-done').hidden]).toEqual([true, true, true, true]);
      // Folded: no road, no chapter heading, no Back / N of 6 / Next; the
      // build plan right under the band.
      expect([road(h), h.$('.plan-chapter__head').hidden, h.$('.plan-chapter__foot').hidden]).toEqual([true, true, true]);
      expect([h.$('#plan-chapter').dataset['folded'], h.$('#plan-chapter-panel').dataset['chapter']]).toEqual(['true', 'build']);
      expect([toggle(h).textContent, toggle(h).getAttribute('aria-expanded'), toggle(h).getAttribute('aria-controls')]).toEqual(['Read the Blueprint', 'false', 'plan-road plan-chapter']);
      expect([h.text('#plan-change'), h.$('#plan-change').getAttribute('aria-describedby'), h.text('#plan-change-hint')])
        .toEqual(['Change the plan', 'plan-change-hint', `Tell ${PLANNER_NAME} what to change. A change comes back as a new version for you to approve.`]);
      // The strip says the same: the build plan has begun, nothing merged.
      expect(h.$('#plan-stage [data-step="build"] .plan-stage__chip').textContent).toBe('0 of 5 merged');
    });

    it('unfolds and folds on Read / Fold the Blueprint with the focus kept on it, keeps that choice for the plan while the standing holds, and has no Finish at the build plan', async () => {
      const h = harness();
      withAgreed(h);
      h.client.build.mockResolvedValue(buildRead());
      await h.view.start();
      toggle(h).focus();
      toggle(h).click();
      expect([road(h), toggle(h).textContent, toggle(h).getAttribute('aria-expanded'), document.activeElement]).toEqual([false, 'Fold the Blueprint', 'true', toggle(h)]);
      expect(JSON.parse(h.store.get(READER_FOLD_KEY)!)).toEqual({ [PLAN]: { at: '3:3::', folded: false } });
      // Unfolded at the build plan, its last stop: Back, and no Finish.
      expect([h.$('#plan-chapter-back').hidden, h.$('#plan-chapter-next').hidden, h.text('#plan-chapter-pos')]).toEqual([false, true, '6 of 6']);
      h.$<HTMLButtonElement>('#plan-chapter-back').click();
      expect([h.$('#plan-chapter-next').hidden, h.text('#plan-chapter-next')]).toEqual([false, 'Next: Build plan ›']);
      // A heist is being built: the choice stands (the same approval).
      await event(h, buildRead({ 'shared-list': 'working' }));
      expect([h.text('#plan-standing-head'), h.text('#plan-standing-says'), road(h)]).toEqual(['Being built', '0 of 5 merged. A minion is building Shared list.', false]);
      toggle(h).focus();
      toggle(h).click();
      expect([road(h), document.activeElement, JSON.parse(h.store.get(READER_FOLD_KEY)!)[PLAN].folded]).toEqual([true, toggle(h), true]);
      toggle(h).click();
      // A page opened again keeps it.
      document.body.replaceChildren();
      const again = harness();
      withAgreed(again);
      again.store.set(READER_FOLD_KEY, h.store.get(READER_FOLD_KEY)!);
      again.client.build.mockResolvedValue(buildRead({ 'shared-list': 'working' }));
      await again.view.start();
      expect([road(again), toggle(again).textContent]).toEqual([false, 'Fold the Blueprint']);
    });

    it('opens the Blueprint for whatever leads into it: a note to send, a Challenge finding, a card\'s link', async () => {
      const h = harness();
      withAgreed(h);
      h.client.build.mockResolvedValue(buildRead());
      await h.view.start();
      const view = h.views.get(PLAN)!;
      h.views.set(PLAN, { ...view, notes: [{ id: 'N1', from: 'owner', finding: null, research: null, text: 'Two lists.', on: { part: 'section', key: 'what', quote: null, occurrence: null, revision: 3 }, status: 'draft', addedAt: 't', sent: null, closing: null, earlier: [] }] });
      h.stream().onEvent({ type: 'plan' });
      await h.settle();
      expect(road(h)).toBe(true);
      h.$<HTMLButtonElement>('#plan-notes-waiting').click();
      expect([road(h), toggle(h).getAttribute('aria-expanded')]).toEqual([false, 'true']);
      // Not kept: a page opened again folds by the standing.
      expect(h.store.get(READER_FOLD_KEY)).toBeUndefined();
      toggle(h).click();
      expect(road(h)).toBe(true);
      document.body.replaceChildren();
      const linked = harness({ cardAsked: 'data-storage' });
      withAgreed(linked);
      linked.client.build.mockResolvedValue(buildRead());
      await linked.view.start();
      await linked.settle();
      expect([road(linked), linked.$('#plan-standing').hidden]).toEqual([false, false]);
    });

    it('says Partly approved while more heists wait for approval and none has started, keeps the Blueprint open, and leads to Approve', async () => {
      const h = harness();
      withAgreed(h);
      const read = buildRead({}, PLAN, true);
      const keep = ['shared-list', 'barcode-scanning', 'quick-add'];
      h.client.build.mockResolvedValue({
        ...read,
        heists: read.heists.map((heist) => (keep.includes(heist.key) ? heist : { ...heist, handover: 'new' as const, entry: null })),
        approvals: [{ ...read.approvals[0]!, selected: keep }],
        status: { ...read.status!, heists: read.status!.heists.map((heist) => (keep.includes(heist.key) ? heist : { ...heist, state: 'planned' as const, jobId: null })) },
      });
      await h.view.start();
      expect([h.text('#plan-standing-head'), h.$('#plan-standing-says').hidden, h.text('#plan-standing-approve')])
        .toEqual(['Partly approved · version 3', true, '3 of 5 heists are with the minions; nothing has started yet. 2 wait for your approval.Go to Approve']);
      expect([road(h), toggle(h).textContent]).toEqual([false, 'Fold the Blueprint']);
      h.$<HTMLButtonElement>('#plan-standing-go-approve').click();
      expect((document.activeElement as HTMLElement).textContent).toBe('Approve');
    });

    it('says Margo is drafting the next version while the minions keep building what was approved, with the Blueprint open; the strip still counts the build', async () => {
      const h = harness();
      withAgreed(h);
      const view = h.views.get(PLAN)!;
      h.views.set(PLAN, { ...view, plan: { ...view.plan, blueprintRevision: 4 }, blueprint: { planId: PLAN, revision: 4, createdAt: 't', format: 2, document: { ...agreed, shape: 'drafting' } } });
      h.client.build.mockResolvedValue({ ...buildRead({ 'shared-list': 'merged', 'barcode-scanning': 'working' }), revision: 4, shape: 'drafting' });
      await h.view.start();
      expect([h.text('#plan-standing-head'), h.text('#plan-standing-says'), h.text('#plan-standing-changing')])
        .toEqual(['Being built', '1 of 5 merged. A minion is building Barcode scanning.', `${PLANNER_NAME} is drafting version 4. The minions keep building what you approved.`]);
      expect(road(h)).toBe(false);
      expect(h.$('#plan-stage [data-step="build"] .plan-stage__chip').textContent).toBe('1 of 5 merged');
      // GC says that draft can be agreed (#808): it waits for the owner, not
      // Margo, and the band leads to Agree the Blueprint. The band reads
      // the summary's `agreeable`, the fact FOR YOU's row is made from.
      const building = buildRead({ 'shared-list': 'merged', 'barcode-scanning': 'working' });
      h.client.build.mockResolvedValue({ ...building, revision: 4, shape: 'drafting', agree: { ready: true, words: null }, status: { ...building.status!, summary: { ...building.status!.summary, agreeable: true } } });
      h.stream().onEvent({ type: 'plan' });
      await h.settle();
      expect(h.text('#plan-standing-changing')).toBe('Version 4 is a draft that waits for you to agree it. The minions keep building what you approved.Go to Agree');
      h.$<HTMLButtonElement>('#plan-standing-go-agree').click();
      expect((document.activeElement as HTMLElement).textContent).toBe('Agree the Blueprint');
      // A read that keeps Go to Agree (a message, say) keeps the same button
      // in place: never taken out and put back, which drops its focus.
      const kept = h.$('#plan-standing-go-agree');
      const moved: MutationRecord[] = [];
      const watch = new MutationObserver((records) => { moved.push(...records); });
      watch.observe(h.$('#plan-standing-changing'), { childList: true });
      h.stream().onEvent({ type: 'plan' });
      await h.settle();
      moved.push(...watch.takeRecords());
      watch.disconnect();
      expect([h.$('#plan-standing-go-agree') === kept, kept.isConnected, moved.length]).toEqual([true, true, 0]);
      // A read that takes Go to Agree away while it has the focus (a card
      // asked): the focus stays in the band, on its heading.
      h.$<HTMLButtonElement>('#plan-standing-go-agree').focus();
      h.client.build.mockResolvedValue({ ...building, revision: 4, shape: 'drafting', agree: { ready: false, words: 'A card waits.' }, status: { ...building.status!, summary: { ...building.status!.summary, agreeable: false } } });
      h.stream().onEvent({ type: 'plan' });
      await h.settle();
      expect([h.$('#plan-standing-go-agree'), document.activeElement?.id]).toEqual([null, 'plan-standing-head']);
      h.client.build.mockResolvedValue({ ...building, revision: 4, shape: 'drafting', agree: { ready: true, words: null }, status: { ...building.status!, summary: { ...building.status!.summary, agreeable: true } } });
      h.stream().onEvent({ type: 'plan' });
      await h.settle();
      // GC's view of another version says nothing of this one: version 5 on
      // screen while the build view is still version 4's, which can be
      // agreed. The band never says version 5 waits to be agreed.
      const four = h.views.get(PLAN)!;
      h.views.set(PLAN, { ...four, plan: { ...four.plan, blueprintRevision: 5 }, blueprint: { ...four.blueprint!, revision: 5 } as PlanViewJson['blueprint'] });
      h.stream().onEvent({ type: 'plan' });
      await h.settle();
      expect(h.$('#plan-standing').hidden || (!h.text('#plan-standing-changing').includes('agree') && h.$('#plan-standing-go-agree') === null)).toBe(true);
    });

    it('draws no band and folds nothing on a plan with nothing handed over, an archived plan, or a build GC can\'t read: the walk ends at Finish as before', async () => {
      const h = harness();
      withAgreed(h);
      await h.view.start();
      expect([h.$('#plan-standing').hidden, h.$('#plan-standing').hasAttribute('role'), road(h)]).toEqual([true, false, false]);
      h.$<HTMLButtonElement>('#plan-tab-build').click();
      expect(h.text('#plan-chapter-next')).toBe('Finish ›');
      const unreadable = buildRead({ 'shared-list': 'working' });
      await event(h, { ...unreadable, status: { ...unreadable.status!, summary: { ...unreadable.status!.summary, unreadable: true } } });
      expect([h.$('#plan-standing').hidden, road(h), h.text('#plan-chapter-next')]).toEqual([true, false, 'Finish ›']);
      document.body.replaceChildren();
      const archived = harness();
      withAgreed(archived);
      const kept = archived.views.get(PLAN)!;
      archived.views.set(PLAN, { ...kept, plan: { ...kept.plan, status: 'archived' } });
      archived.client.build.mockResolvedValue(buildRead(Object.fromEntries(KEYS.map((key) => [key, 'merged' as const]))));
      await archived.view.start();
      expect([archived.$('#plan-standing').hidden, road(archived)]).toEqual([true, false]);
    });

    it('says a change of standing once, politely, and not the standing a plan opens with', async () => {
      const h = harness();
      withAgreed(h);
      h.client.build.mockResolvedValue(buildRead());
      await h.view.start();
      const voice = h.$('.plan-standing__voice');
      expect([voice.getAttribute('role'), voice.getAttribute('aria-live'), voice.textContent]).toEqual(['status', 'polite', '']);
      await event(h, buildRead({ 'shared-list': 'working' }));
      expect(voice.textContent).toBe('Being built. 0 of 5 merged. A minion is building Shared list.');
      await event(h, buildRead({ 'shared-list': 'working', 'barcode-scanning': 'working' }));
      expect(voice.textContent).toBe('Being built. 0 of 5 merged. A minion is building Shared list.');
    });

    it('puts the focus in Margo\'s composer on Change the plan', async () => {
      const h = harness();
      withAgreed(h);
      h.client.build.mockResolvedValue(buildRead());
      await h.view.start();
      h.$<HTMLButtonElement>('#plan-change').click();
      expect(document.activeElement).toBe(h.$('#plan-input'));
    });
  });
});

describe('the Plan room page: a conflict answer is being written', () => {
  it('says Margo is writing version N+1 from the owner\'s answer while her turn is on, and offers Ask her again once she is idle without it', async () => {
    const h = harness();
    const view = h.views.get(PLAN)!;
    const conflict: PlanViewQuestionJson = {
      ...card('conflict-requirement-r3-abc', 6, {
        status: 'answered', answeredBy: 'owner', answeredAt: 't',
        answer: { kind: 'change', text: 'Type it instead; scanning can wait.' }, note: 'Keep it simple.',
        changedSinceBlueprint: true,
      }),
      card: {
        kind: 'conflict',
        question: 'The plan and the work disagree about R3',
        context: "Quick add's minion found that the plan can't be built as it says here.",
        tag: null,
        options: [{ id: 'leave', label: 'Leave the plan as it is', consequence: "If it can't be built as written, Quick add stops and is not merged." }],
        recommendedOption: null,
        recommendation: null,
        keep: null,
        conflict: { part: 'requirement-R3', label: 'R3', revision: 3, planSays: 'R3: Adding takes a scan.', ifNothing: 'Quick add stays stopped.', turnedOut: null, buildable: null },
      },
    };
    h.views.set(PLAN, { ...view, questions: [...view.questions, conflict] });
    h.client.messages.mockResolvedValue({ messages: [], turn: { state: 'queued', partial: '' }, owed: 0, owedAnswers: 1 });
    await h.view.start();
    expect(h.text('#plan-live')).toContain('Margo is writing version 4 from your answer.');
    expect(h.$('#plan-retry').hidden).toBe(true);
    // Her turn ends with no version 4: she is not writing it, and the page
    // says so and offers Ask her again (GC counts the answer as owed).
    h.stream().onEvent({ type: 'turn', state: 'thinking', partial: '' });
    h.client.messages.mockResolvedValue({ messages: [], turn: { state: 'idle', partial: '' }, owed: 0, owedAnswers: 1 });
    h.stream().onEvent({ type: 'turn', state: 'idle', partial: '' });
    await h.settle();
    expect(h.$('#plan-live').hidden).toBe(true);
    expect(h.$('#plan-retry').hidden).toBe(false);
    expect(h.$('#plan-retry button').hidden).toBe(false);
    expect(h.text('.plan-talk__retry-text')).toBe(`${PLANNER_NAME} has not written version 4 from your answer yet.`);
    h.$<HTMLButtonElement>('#plan-retry button').click();
    await h.settle();
    expect(h.client.retry).toHaveBeenCalledWith(PLAN);
    // Once the new version knows the answer, the line goes.
    h.views.set(PLAN, { ...view, blueprint: { ...view.blueprint!, revision: 4 }, questions: [...view.questions, { ...conflict, changedSinceBlueprint: false }] });
    h.stream().onEvent({ type: 'plan' });
    await h.settle();
    expect(h.$('#plan-live').hidden).toBe(true);
  });
});


describe('the Plan page: conflicts waiting for a place, and an unknown ?card=', () => {
  it('says how many reports wait for a free place in the order reported', async () => {
    const h = harness();
    const view = h.views.get(PLAN)!;
    h.views.set(PLAN, { ...view, waitingConflicts: [
      { key: 'conflict-r5', part: 'requirement-R5', label: 'R5', askedAt: 't1' },
      { key: 'conflict-r6', part: 'requirement-R6', label: 'R6', askedAt: 't2' },
    ] });
    await h.view.start();
    // In the header's first row: the list under Waiting on you went (owner
    // ruling 2026-12-19, option A).
    expect(h.$('#plan-conflict-queue').hidden).toBe(false);
    expect(h.text('#plan-conflict-queue')).toBe('2 reports wait for a free place in the order reported.');
  });

  it('leaves the deck closed and says plainly when ?card= names no card here', async () => {
    const deck = deckDouble();
    const h = harness({ mountDeck: deck.mount, cardAsked: 'no-such-key' });
    await h.view.start();
    expect(deck.mounts).toHaveLength(0);
    expect(h.text('.plan-room__notice')).toContain('That card is not here on this plan.');
    expect(h.$('#plan-deck-layer').hidden).toBe(true);
    // The stream's first event does not wipe the line the first read left.
    h.stream().onEvent({ type: 'turn', state: 'idle', partial: '' });
    await h.settle();
    expect(h.text('.plan-room__notice')).toContain('That card is not here on this plan.');
    expect(h.$('.plan-room__notice').hidden).toBe(false);
  });
});


describe('the Plan page card: the part in its place', () => {
  it('links a conflict card to its requirement on the Blueprint and to its step in How it works', async () => {
    const shown: string[] = [];
    const sections = (mount: HTMLElement) => ({
      update: () => { mount.textContent = 'sections'; },
      showRequirement: (id: string) => { shown.push(`requirement:${id}`); return true; },
      dispose: () => undefined,
    });
    const flow = (mount: HTMLElement) => ({
      update: () => { mount.textContent = 'flow'; },
      showStep: (id: string) => { shown.push(`step:${id}`); return true; },
      dispose: () => undefined,
    });
    const deck = deckDouble();
    const h = harness({ mountDeck: deck.mount, blueprintParts: { sections, flow } });
    const doc = {
      shape: 'drafting', sections: { what: 'What', who: 'Who', done: 'Done', scope: 'Scope' },
      requirements: [{ id: 'R3', text: 'Adding takes a scan or a few typed letters.', dropped: false }],
      assumptions: [], ideas: [],
      flow: {
        lanes: [{ id: 'you', name: 'You' }],
        steps: [
          { id: 'start', lane: 'you', kind: 'start', title: 'Start', what: null, icon: null, next: 'add', branches: [], behind: false, unsure: null, decidedBy: [], requirements: [] },
          { id: 'add', lane: 'you', kind: 'step', title: 'You add oat milk', sub: null, what: 'You add it.', icon: 'barcode', next: 'end', branches: [], behind: false, unsure: null, decidedBy: [], requirements: ['R3'] },
          { id: 'end', lane: 'you', kind: 'end', title: 'Done', what: null, icon: 'done', next: null, branches: [], behind: false, unsure: null, decidedBy: [], requirements: [] },
        ],
      },
      build: null,
    };
    const conflictCard: PlanViewQuestionJson = {
      ...card('conflict-step-add', 6, { changedSinceBlueprint: false }),
      card: {
        kind: 'conflict',
        question: 'The plan and the work disagree about the step “You add oat milk”',
        context: "Quick add's minion found that the plan can't be built as it says here.",
        tag: null,
        options: [{ id: 'leave', label: 'Leave the plan as it is', consequence: "If it can't be built as written, Quick add stops and is not merged." }],
        recommendedOption: null, recommendation: null, keep: null,
        conflict: { part: 'step-add', label: 'the step “You add oat milk”', revision: 3, planSays: 'You add it.', ifNothing: 'Quick add stays stopped.', turnedOut: null, buildable: null },
      },
    };
    const view = h.views.get(PLAN)!;
    h.views.set(PLAN, {
      ...view,
      blueprint: { planId: PLAN, revision: 3, createdAt: 't', format: 2, document: doc as never },
      questions: [conflictCard],
    });
    await h.view.start();
    // FOR YOU's conflict row opens the card in the deck, which has its
    // places (the list under Waiting on you went, owner ruling 2026-12-19).
    h.forYou();
    expect(h.fyRow('conflict')!.querySelector('.plan-fy__act')!.getAttribute('aria-label')).toBe('Open the card');
    h.fyRow('conflict')!.querySelector<HTMLButtonElement>('.plan-fy__act')!.click();
    expect(deck.mounts.at(-1)!.options.startAt).toBe('conflict-step-add');
    const links = deck.mounts.at(-1)!.options.partLinks!('step-add');
    expect(links.map((link) => link.label)).toEqual(['See R3 on the Blueprint', 'See the step “You add oat milk” in How it works']);
    links[0]!.open();
    links[1]!.open();
    expect(shown).toEqual(['requirement:R3', 'step:add']);
  });
});

describe('decision board mounts in the Plan room (#745)', () => {
  it('updates a mounted board in place from fresh Blueprint/build reads, keeps its note and draft state, and turns read-only on an older revision', async () => {
    const deck = deckDouble();
    const part = () => ({ update: () => undefined, dispose: () => undefined });
    // The address opens the deck at the board (BUILD's "Open in the Plan
    // room"): the waiting list's Open board went (owner ruling 2026-12-19).
    const h = harness({ mountDeck: deck.mount, blueprintParts: { sections: part, flow: part, build: part }, cardAsked: 'board-layout' });
    const baseCard: PlanViewQuestionJson = {
      ...card('board-layout', 1),
      card: {
        kind: 'options', question: 'How should the pantry look?', context: 'Look.', tag: null,
        options: [
          { id: 'list', label: 'A list', consequence: 'One row each.' },
          { id: 'grid', label: 'A grid', consequence: 'Cards.' },
        ],
        recommendedOption: 'list', recommendation: 'A list.', keep: null, board: { releases: ['shared-list'] },
      },
    };
    const documentOf = (title: string): Record<string, unknown> => {
      // The document as GC sends it, read (every step with its decidedBy):
      // the room reads the steps for the chapters' dots.
      const raw = JSON.parse(JSON.stringify(exampleDocument(PANTRY_AGREED)).replace(/"title"\s*:\s*"Shared list"/u, `"title":${JSON.stringify(title)}`)) as { build?: { heists?: { after?: string[]; because?: string | null }[] } };
      if (raw.build?.heists !== undefined) {
        raw.build.heists = raw.build.heists.map((heist) => ({ ...heist, after: heist.after ?? [], because: heist.because ?? null }));
      }
      return raw as Record<string, unknown>;
    };
    const buildOf = (revision: number, title: string): PlanBuildJson => ({
      planId: PLAN, revision, shape: 'agreed', sha256: 'a'.repeat(64), repo: 'pantry-pal',
      holds: [{ key: 'board-layout', reason: 'waiting', steps: [], wholePlan: false, heists: ['shared-list'], board: true }], limits: [],
      heists: [{ key: 'shared-list', title, handover: 'new', entry: null, base: null, changes: [], moves: [] }],
      dropped: [], blueprintFile: { path: '.gru-command/plans/pantry-pal.md', current: true }, approvals: [], mergedBy: 'owner', notesWaiting: [],
    });
    const view = h.views.get(PLAN)!;
    h.views.set(PLAN, {
      ...view,
      plan: { ...view.plan, blueprintRevision: 2, repo: 'pantry-pal' },
      blueprint: { planId: PLAN, revision: 2, createdAt: 't', format: 2, document: documentOf('Shared list') as never },
      questions: [baseCard],
    });
    h.client.build.mockResolvedValue(buildOf(2, 'Shared list'));
    await h.view.start();
    await h.settle();
    expect(deck.mounts).toHaveLength(1);
    expect(deck.mounts[0]!.options.startAt).toBe('board-layout');
    expect(deck.mounts[0]!.options.readOnly?.()).toBe(false);
    const host = document.createElement('div');
    deck.mounts[0]!.root.append(host);
    deck.mounts[0]!.options.board!(host, baseCard);
    // Embedded in the deck: the board draws no duplicate question head.
    expect(host.querySelector('.plan-board__question')).toBeNull();
    expect(host.querySelector('.plan-board__releases')?.textContent).toBe('Releases for the build: Shared list. Build in pantry-pal.');
    const note = host.querySelector<HTMLTextAreaElement>('.plan-board__note')!;
    note.value = 'Keep this note.';
    note.dispatchEvent(new Event('input', { bubbles: true }));
    // A new Blueprint revision renames the released heist; the mounted board
    // updates in place from the fresh document and build view.
    const current = h.views.get(PLAN)!;
    h.views.set(PLAN, {
      ...current,
      plan: { ...current.plan, blueprintRevision: 3 },
      blueprint: { planId: PLAN, revision: 3, createdAt: 't', format: 2, document: documentOf('Shared list, renamed') as never },
    });
    h.client.build.mockResolvedValue(buildOf(3, 'Shared list, renamed'));
    h.stream().onEvent({ type: 'plan' });
    await h.settle();
    expect(host.querySelector('.plan-board__releases')?.textContent).toBe('Releases for the build: Shared list, renamed. Build in pantry-pal.');
    expect(host.querySelector<HTMLTextAreaElement>('.plan-board__note')?.value).toBe('Keep this note.');
    // A refused approval (the build changed under it) reads the newest
    // Blueprint and build again, keeps the note and choice, and shows the
    // route's words on the current card.
    host.querySelectorAll<HTMLButtonElement>('.plan-board__pick')[1]!.click();
    h.client.approveBuild.mockRejectedValueOnce(new PlanClientError('build_changed', 'the build plan changed since you read it: read it again', 409));
    h.client.build.mockResolvedValue(buildOf(4, 'Shared list, newest'));
    const beforeRefusal = h.views.get(PLAN)!;
    h.views.set(PLAN, {
      ...beforeRefusal,
      plan: { ...beforeRefusal.plan, blueprintRevision: 4 },
      blueprint: { planId: PLAN, revision: 4, createdAt: 't', format: 2, document: documentOf('Shared list, newest') as never },
    });
    host.querySelector<HTMLButtonElement>('.plan-board__approve')!.click();
    await h.settle();
    expect(host.querySelector('.plan-board__error')?.textContent).toContain('the build plan changed since you read it');
    expect(host.querySelector('.plan-board__releases')?.textContent).toBe('Releases for the build: Shared list, newest. Build in pantry-pal.');
    expect(host.querySelector<HTMLTextAreaElement>('.plan-board__note')?.value).toBe('Keep this note.');
    expect(host.querySelectorAll<HTMLButtonElement>('.plan-board__pick')[1]!.getAttribute('aria-checked')).toBe('true');
    expect(host.querySelector<HTMLButtonElement>('.plan-board__approve')?.getAttribute('aria-disabled')).toBeNull();
    // Viewing an older Blueprint revision makes the mounted board read-only.
    h.$('#plan-doc-body').dispatchEvent(new CustomEvent(BLUEPRINT_SHOWN_EVENT, { detail: 1 }));
    expect(host.querySelector('.plan-board__wait')?.textContent).toContain('older Blueprint version');
    expect(host.querySelector<HTMLButtonElement>('.plan-board__approve')?.getAttribute('aria-disabled')).toBe('true');
    expect(host.querySelector<HTMLTextAreaElement>('.plan-board__note')?.value).toBe('Keep this note.');
  });

  it('opens an archived plan\'s board read-only from its link, with no deck actions', async () => {
    const deck = deckDouble();
    const part = () => ({ update: () => undefined, dispose: () => undefined });
    const h = harness({ mountDeck: deck.mount, blueprintParts: { sections: part, flow: part, build: part }, cardAsked: 'board-layout' });
    const boardCard: PlanViewQuestionJson = {
      ...card('board-layout', 1),
      card: {
        kind: 'options', question: 'How should the pantry look?', context: 'Look.', tag: null,
        options: [{ id: 'list', label: 'A list', consequence: 'One row each.' }, { id: 'grid', label: 'A grid', consequence: 'Cards.' }],
        recommendedOption: 'list', recommendation: 'A list.', keep: null, board: { releases: [] },
      },
    };
    const view = h.views.get(PLAN)!;
    h.views.set(PLAN, {
      ...view,
      plan: { ...view.plan, status: 'archived' },
      blueprint: { planId: PLAN, revision: 1, createdAt: 't', format: 1, body: '# Pantry Pal' },
      questions: [boardCard],
    });
    await h.view.start();
    await h.settle();
    expect(deck.mounts).toHaveLength(1);
    expect(deck.mounts[0]!.options.startAt).toBe('board-layout');
    expect(deck.mounts[0]!.options.readOnly?.()).toBe(true);
    expect(deck.mounts[0]!.options.questions.map((question) => question.key)).toEqual(['board-layout']);
    const host = document.createElement('div');
    deck.mounts[0]!.root.append(host);
    deck.mounts[0]!.options.board!(host, boardCard);
    expect(host.querySelector('.plan-board__wait')?.textContent).toContain('archived');
    expect(host.querySelector<HTMLButtonElement>('.plan-board__approve')?.getAttribute('aria-disabled')).toBe('true');
  });
});

describe('GAME DEV marker on the Plan room', () => {
  it('shows the marker only for a plan in an explicit game-dev repository', async () => {
    const h = harness();
    const gameView = h.views.get(PLAN)!;
    h.views.set(PLAN, { ...gameView, plan: { ...gameView.plan, gameDev: true } });
    await h.view.start();
    expect([h.$('.plan-mode-chip').hidden, h.$('.plan-mode-chip').textContent]).toEqual([false, 'GAME DEV']);
    expect(h.$('.plan-mode-chip').parentElement?.classList.contains('plan-pane__title')).toBe(true);
    expect(h.$('.plan-pane__title').querySelector('.lbl')?.textContent).toContain('Blueprint');
    h.views.set(OTHER, { ...h.views.get(OTHER)!, plan: { ...h.views.get(OTHER)!.plan, gameDev: undefined } });
    h.router.go(OTHER, true);
    await h.view.show(OTHER);
    expect(h.$('.plan-mode-chip').hidden).toBe(true);
  });
});

describe('the Blueprint as six chapters in the room (owner ruling 2026-12-19, look C)', () => {
  const agreed = exampleDocument(PANTRY_AGREED);
  /** Pantry Pal's agreed version 3, its waiting cards as `questions` says. */
  const agreedPlan = (h: ReturnType<typeof harness>, questions?: readonly PlanViewQuestionJson[]): void => {
    const view = h.views.get(PLAN)!;
    h.views.set(PLAN, {
      ...view, plan: { ...view.plan, blueprintRevision: 3, repo: 'pantry-pal' },
      blueprint: { planId: PLAN, revision: 3, createdAt: 't', format: 2, document: agreed },
      ...(questions === undefined ? {} : { questions: [...questions] }),
    });
  };
  const onScreen = (h: ReturnType<typeof harness>): string | undefined => h.$('#plan-tabs [aria-selected="true"]').dataset['chapter'];
  const approvedBuild = (planId: string): PlanBuildJson => ({
    planId, revision: 3, shape: 'agreed', sha256: 'b'.repeat(64), repo: 'pantry-pal', holds: [], limits: [], heists: [], dropped: [],
    blueprintFile: { path: '.gru-command/plans/pantry-pal-00000000.md', current: true },
    approvals: [{ approvalId: 'v3-1', planId, revision: 3, sha256: 'b'.repeat(64), selected: [], moved: [], cancelled: [], blueprintFile: true, repo: 'pantry-pal', after: null, approvedAt: 't' }],
    mergedBy: 'owner', notesWaiting: [],
  });

  it('opens BUILD\'s "Open the build plan" (?build=1) under its FOR YOU row once the plan and BUILD\'s rows are read, once; with no such row, at the Build plan chapter', async () => {
    const ready = { total: 5, merged: 0, ready: 0, failed: 0, held: 0, started: false, unreadable: false, approvable: true };
    const h = harness({ buildAsked: true });
    agreedPlan(h, []);
    await h.view.start();
    // Not before BUILD's rows are read.
    expect([onScreen(h), h.forYouRoot.querySelector('#plan-fy-open-build')]).toEqual(['idea', null]);
    const rows = () => ownerRowsOf(boardPlanOf(h.views.get(PLAN)!, { build: ready }));
    h.forYou(rows());
    const panel = h.forYouRoot.querySelector<HTMLElement>('#plan-fy-open-build')!;
    expect([h.fyRow('build')!.querySelector('.plan-fy__act')!.getAttribute('aria-expanded'), panel.querySelector('.plan-fy__build')!.childElementCount > 0, panel.querySelector('.plan-fy__reading')]).toEqual(['true', true, null]);
    // Once: folded, a later snapshot leaves it folded.
    h.fyRow('build')!.querySelector<HTMLButtonElement>('.plan-fy__act')!.click();
    h.forYou(rows());
    expect(h.forYouRoot.querySelector('#plan-fy-open-build')).toBeNull();
    document.body.replaceChildren();

    // Nothing to approve: the Build plan chapter.
    const none = harness({ buildAsked: true });
    agreedPlan(none, []);
    await none.view.start();
    none.forYou();
    expect(onScreen(none)).toBe('build');
  });

  it('opens a plan on Build plan once it is approved, else on The idea: a waiting card neither picks the chapter nor dots its stop (FOR YOU lists it)', async () => {
    // Her cards on "Where does the list live?" and "How do you sign in?"
    // stand on steps of How it works: FOR YOU lists them, so that stop has
    // no dot and the plan opens on The idea (owner ruling 2026-12-19,
    // option A, replacing that part of the Chapters ruling).
    const dotted = harness();
    agreedPlan(dotted);
    await dotted.view.start();
    expect(onScreen(dotted)).toBe('idea');
    expect(dotted.$('#plan-tab-flow .plan-road__dot').hidden).toBe(true);
    expect(dotted.$('#plan-doc-body').dataset['chapter']).toBe('idea');
    document.body.replaceChildren();

    const approved = harness();
    agreedPlan(approved, []);
    approved.client.build.mockImplementation(async (planId: string) => approvedBuild(planId));
    await approved.view.start();
    expect(onScreen(approved)).toBe('build');
    document.body.replaceChildren();

    const fresh = harness();
    agreedPlan(fresh, []);
    await fresh.view.start();
    expect(onScreen(fresh)).toBe('idea');
    // A later read leaves the owner on the chapter they chose.
    fresh.$<HTMLButtonElement>('#plan-tab-decisions').click();
    fresh.client.build.mockImplementation(async (planId: string) => approvedBuild(planId));
    fresh.stream().onEvent({ type: 'plan' });
    await fresh.settle();
    expect(onScreen(fresh)).toBe('decisions');
    document.body.replaceChildren();

    // A plan begun from nothing: its first read has no Blueprint, so the
    // stop is chosen when version 1 comes, The idea; the phone stays on
    // Margo, where the owner is talking.
    const begun = harness();
    const blank = begun.views.get(PLAN)!;
    begun.views.set(PLAN, { ...blank, plan: { ...blank.plan, blueprintRevision: 0 }, blueprint: null });
    await begun.view.start();
    expect([begun.$('.plan-room__panes').dataset['view'], onScreen(begun)]).toEqual(['talk', 'idea']);
    agreedPlan(begun);
    begun.stream().onEvent({ type: 'plan' });
    await begun.settle();
    expect([begun.$('.plan-room__panes').dataset['view'], onScreen(begun)]).toEqual(['talk', 'idea']);
  });

  it('gives a plan whose repository GC could not create no dot: FOR YOU lists it, and the plan opens on The idea', async () => {
    const h = harness();
    agreedPlan(h, []);
    h.client.build.mockImplementation(async (planId: string): Promise<PlanBuildJson> => ({
      ...approvedBuild(planId), repo: null, approvals: [],
      newRepository: { suggested: 'pantry-pal', creating: null, created: null, failure: { approvalId: 'v3-1', name: 'pantry-pal', host: 'github.com', step: 'remote', words: 'GitHub refused to create pantry-pal.', failedAt: 't' } },
    }));
    await h.view.start();
    expect([onScreen(h), h.$('#plan-tab-build .plan-road__dot').hidden]).toEqual(['idea', true]);
  });

  it('puts a coral dot on the chapter of each Challenge finding still to sort (FOR YOU does not list them); a sorted one, or an archived plan, has none', async () => {
    const finding = (id: string, part: PlanNoteOnJson['part'], key: string, sorted = false): PlanHelperRunJson['findings'][number] => ({
      id, reader: 'skeptic', weight: 'look', says: `Finding ${id}.`, on: { part, key, quote: null, occurrence: null },
      sorted: sorted ? { how: 'dropped', note: null, at: 't' } : null,
    });
    const withFindings = (h: ReturnType<typeof harness>, findings: readonly PlanHelperRunJson['findings'][number][], status: 'planning' | 'archived' = 'planning'): void => {
      agreedPlan(h, []);
      const view = h.views.get(PLAN)!;
      h.views.set(PLAN, {
        ...view, plan: { ...view.plan, status },
        helpers: [{ id: 'H1', kind: 'challenge', revision: 3, startedAt: 't', readers: [{ reader: 'skeptic', state: 'done', waits: null, detail: null, endedAt: 't' }], findings: [...findings], running: false }],
      });
    };
    const dotted = (h: ReturnType<typeof harness>): string[] => [...h.root.querySelectorAll<HTMLElement>('#plan-tabs .plan-road__dot')]
      .filter((dot) => !dot.hidden).map((dot) => `${dot.closest<HTMLElement>('[data-chapter]')!.dataset['chapter']}:${dot.dataset['tone']}`);
    const h = harness();
    withFindings(h, [
      finding('F1', 'requirement', 'R2'), finding('F2', 'section', 'today'), finding('F3', 'assumption', 'household'),
      finding('F4', 'heist', 'quick-add'), finding('F5', 'section', 'what', true), finding('F6', 'picture', 'home'),
    ]);
    await h.view.start();
    // The design record's coral dot: "Challenge findings to sort" (owner
    // ruling 2026-12-19, look C); F5 is sorted, F6 is on no chapter.
    expect(dotted(h)).toEqual(['requirements:wait', 'built:wait', 'decisions:wait', 'build:wait']);
    // A dot no longer picks where the plan opens.
    expect(onScreen(h)).toBe('idea');
    document.body.replaceChildren();

    const archived = harness();
    withFindings(archived, [finding('F1', 'requirement', 'R2')], 'archived');
    await archived.view.start();
    expect(dotted(archived)).toEqual([]);
    document.body.replaceChildren();

    // A waiting card dots no chapter, on a step of How it works or not:
    // FOR YOU lists it (owner ruling 2026-12-19, option A; it replaces the
    // review's A4 dots for cards).
    const offFlow = harness();
    agreedPlan(offFlow, [card('colour', 1)]);
    await offFlow.view.start();
    expect([dotted(offFlow), onScreen(offFlow)]).toEqual([[], 'idea']);
    document.body.replaceChildren();
    const both = harness();
    agreedPlan(both);
    await both.view.start();
    expect([dotted(both), onScreen(both)]).toEqual([[], 'idea']);
  });

  it('pages What changed? by chapter: each shows only its own changes, a blue mark on every stop with some, and one with none says so', async () => {
    // Owner ruling 2026-12-19: What changed? applies to every tab.
    const h = harness();
    agreedPlan(h, []);
    // Version 2 said the idea otherwise, read R2 otherwise, and showed a
    // picture under How it is built that version 3 took out.
    const older = JSON.parse(JSON.stringify(agreed)) as { sections: Record<string, string | null>; requirements: { id: string; text: string }[]; pictures?: Record<string, string[]> };
    older.sections['what'] = 'Pantry Pal is a list.';
    older.requirements[1]!.text = 'A change shows for the other within a day.';
    older.pictures = { how: ['kitchen@1'] };
    h.client.revisions.mockResolvedValue([
      { planId: PLAN, revision: 3, createdAt: 't', format: 2 as never, shape: null, chars: 60 },
      { planId: PLAN, revision: 2, createdAt: 't', format: 2 as never, shape: null, chars: 60 },
    ]);
    h.client.blueprint.mockImplementation(async (planId: string, revision: number) => (revision === 2
      ? { planId, revision: 2, createdAt: 't', format: 2, document: older } as never
      : { ...h.views.get(planId)!.blueprint!, revision }));
    await h.view.start();
    const marked = (): string[] => [...h.root.querySelectorAll<HTMLElement>('#plan-tabs .plan-road__changed')]
      .filter((mark) => !mark.hidden).map((mark) => mark.closest<HTMLElement>('[data-chapter]')!.dataset['chapter']!);
    expect([onScreen(h), marked()]).toEqual(['idea', []]);
    h.$<HTMLButtonElement>('.plan-bp__comparebtn').click();
    await h.settle();
    // Still paged: the road and Back / Next stay, and they page the changes.
    expect([h.$('#plan-road').hidden, h.$('.plan-chapter__foot').hidden, h.$('.plan-bp__compare').dataset['paged']]).toEqual([false, false, 'true']);
    expect(marked()).toEqual(['idea', 'requirements', 'built']);
    expect([h.text('#plan-tab-idea .plan-road__sr'), h.text('#plan-tab-flow .plan-road__sr')]).toEqual([', has changes', '']);
    // Each change says which block it is of: the chapter on screen shows its own.
    expect([...h.root.querySelectorAll<HTMLElement>('.plan-bp__compare [data-block]')].map((part) => part.dataset['block'])).toEqual(['requirements', 'what', 'how']);
    expect(h.text('.plan-bp__compare .plan-bp__cpic[data-block="how"]')).toBe('A picture was taken out of How it is built: "kitchen".');
    expect([h.$('#plan-chapter-empty').hidden, h.$('.plan-chapter__head').hidden, h.$('#plan-doc-body').dataset['chapter']]).toEqual([true, false, 'idea']);
    // How it works has none: it says so, under the comparison, and Next
    // puts the focus on its heading.
    h.$<HTMLButtonElement>('#plan-chapter-next').click();
    await h.settle();
    expect([onScreen(h), h.$('#plan-chapter-empty').hidden, h.text('#plan-chapter-empty')]).toEqual(['flow', false, 'Nothing in How it works changed from version 2 to version 3.']);
    expect(h.$('#plan-chapter-empty').previousElementSibling).toBe(h.$('#plan-doc-body'));
    expect(document.activeElement).toBe(h.$('#plan-chapter-title'));
    // Done: the marks go, and the chapter's empty line is back above its blocks.
    h.$<HTMLButtonElement>('.plan-bp__cdone').click();
    await h.settle();
    expect([marked(), h.$('#plan-chapter-empty').nextElementSibling === h.$('#plan-doc-body')]).toEqual([[], true]);
    // Finish while comparing puts What changed? away: it is not left pressed
    // over the end card, and the end card keeps the focus.
    h.$<HTMLButtonElement>('.plan-bp__comparebtn').click();
    await h.settle();
    h.$<HTMLButtonElement>('#plan-tab-build').click();
    h.$<HTMLButtonElement>('#plan-chapter-next').click();
    await h.settle();
    expect([h.$('#plan-chapter-end').hidden, h.$('.plan-bp__comparebtn').getAttribute('aria-pressed'), h.root.querySelector('.plan-bp__compare'), marked()])
      .toEqual([false, 'false', null, []]);
    expect(document.activeElement).toBe(h.$('#plan-chapter-end'));
    document.body.replaceChildren();

    // A version written before the Blueprint had chapters is compared as
    // one text: not paged, as that Blueprint is not.
    const text = harness();
    text.client.revisions.mockResolvedValue([
      { planId: PLAN, revision: 3, createdAt: 't', format: 1 as never, shape: null, chars: 60 },
      { planId: PLAN, revision: 2, createdAt: 't', format: 1 as never, shape: null, chars: 60 },
    ]);
    const latestText = (text.views.get(PLAN)!.blueprint as { readonly body: string }).body;
    text.client.blueprint.mockImplementation(async (planId: string, revision: number) => ({ ...text.views.get(planId)!.blueprint!, revision, body: revision === 2 ? '# Pantry Pal\n\nOlder.' : latestText } as never));
    await text.view.start();
    text.$<HTMLButtonElement>('.plan-bp__comparebtn').click();
    await text.settle();
    expect([text.$('.plan-bp__compare').dataset['paged'], text.$('#plan-road').hidden, marked()]).toEqual(['false', true, []]);
  });

  it('opens the window of six first when a link from BUILD reaches the seventh FOR YOU row: a card\'s link (?card=) in the deck as before, "Open the build plan" (?build=1) under its row', async () => {
    const boardCard = card('board-layout', 1, {
      card: {
        kind: 'options', question: 'How should the pantry look?', context: 'Look.', tag: null,
        options: [{ id: 'list', label: 'A list', consequence: 'One row each.' }, { id: 'grid', label: 'A grid', consequence: 'Cards.' }],
        recommendedOption: 'list', recommendation: 'A list.', keep: null, board: { releases: [] },
      },
    });
    // Six pull requests of the plan ahead of its own row: BUILD's order
    // (newest first) puts that row seventh.
    const prs = Array.from({ length: 6 }, (_, index): OwnerPrRow => {
      const at = `2026-12-19T10:0${5 - index}:00.000Z`;
      return { kind: 'pr', actionId: `owner-pr:j${index}`, ts: at, pr: { id: `owner-pr:j${index}`, jobId: `j${index}`, jobTitle: `Heist ${index}`, repo: 'pantry-pal', prUrl: `https://github.com/acme/pantry-pal/pull/${index + 1}`, sha: 'a'.repeat(40), checkedAt: at, plan: { id: PLAN, name: 'Pantry Pal' } } };
    });
    const shown = (h: ReturnType<typeof harness>): readonly [number, boolean] => [
      h.forYouRoot.querySelectorAll('.plan-fy__row').length, h.forYouRoot.querySelector<HTMLElement>('button.board-band__more')?.hidden ?? true,
    ];
    // No link: six rows and BUILD's button.
    const plain = harness();
    agreedPlan(plain, [boardCard]);
    await plain.view.start();
    plain.view.setOwnerRows([...prs, ...ownerRowsOf(boardPlanOf(plain.views.get(PLAN)!))]);
    expect([...shown(plain), plain.fyRow('board')]).toEqual([6, false, null]);
    document.body.replaceChildren();

    const deck = deckDouble();
    const h = harness({ mountDeck: deck.mount, cardAsked: 'board-layout' });
    agreedPlan(h, [boardCard]);
    await h.view.start();
    expect(deck.mounts).toHaveLength(1);
    h.view.setOwnerRows([...prs, ...ownerRowsOf(boardPlanOf(h.views.get(PLAN)!))]);
    expect([...shown(h), h.fyRow('board') !== null]).toEqual([7, true, true]);
    document.body.replaceChildren();

    // BUILD's rows read before the plan: the same.
    const first = harness({ mountDeck: deck.mount, cardAsked: 'board-layout' });
    agreedPlan(first, [boardCard]);
    first.view.setOwnerRows([...prs, ...ownerRowsOf(boardPlanOf(first.views.get(PLAN)!))]);
    await first.view.start();
    expect([...shown(first), first.fyRow('board') !== null]).toEqual([7, true, true]);
    document.body.replaceChildren();

    const ready = { total: 5, merged: 0, ready: 0, failed: 0, held: 0, started: false, unreadable: false, approvable: true };
    const build = harness({ buildAsked: true });
    agreedPlan(build, []);
    await build.view.start();
    build.view.setOwnerRows([...prs, ...ownerRowsOf(boardPlanOf(build.views.get(PLAN)!, { build: ready }))]);
    const panel = build.forYouRoot.querySelector<HTMLElement>('#plan-fy-open-build');
    expect([...shown(build), panel?.previousElementSibling === build.fyRow('build'), build.fyRow('build')?.querySelector('.plan-fy__act')?.getAttribute('aria-expanded')]).toEqual([7, true, true, 'true']);
  });

  it('shows what waits above the room as FOR YOU, a labelled region: one row per thing with its one button; a board opens under its row and Escape folds it onto that button', async () => {
    const h = harness();
    const board = card('board-layout', 1, {
      card: {
        kind: 'options', question: 'How should the pantry look?', context: 'Look.', tag: null,
        options: [{ id: 'list', label: 'A list', consequence: 'One row each.' }, { id: 'grid', label: 'A grid', consequence: 'Cards.' }],
        recommendedOption: 'list', recommendation: 'A list.', keep: null, board: { releases: [] },
      },
    });
    agreedPlan(h, [board, card('sign-in', 2)]);
    await h.view.start();
    h.forYou();
    // Above both panes, named by its headline; the chip, its list and
    // Answer the deck went (owner ruling 2026-12-19, option A).
    const band = h.forYouRoot;
    expect([band.getAttribute('role'), band.getAttribute('aria-labelledby'), band.nextElementSibling === h.root]).toEqual(['region', 'plan-fy-headline', true]);
    expect(h.text('#plan-fy-headline')).toBe('2 things wait on you in Pantry Pal');
    expect(h.root.querySelector('#plan-waiting-count, #plan-deck-open, #plan-wait-pop')).toBeNull();
    const rows = [...band.querySelectorAll<HTMLElement>('.plan-fy__row')];
    expect(rows.map((row) => [row.dataset['kind'], row.querySelector('.plan-fy__kind')?.textContent, row.querySelectorAll('.plan-fy__act').length])).toEqual([
      ['board', 'Decision board', 1], ['questions', 'Questions', 1],
    ]);
    // The board opens under its row, at the band's width: the board BUILD
    // uses, not a card in the deck.
    const act = h.fyRow('board')!.querySelector<HTMLButtonElement>('.plan-fy__act')!;
    expect([act.getAttribute('aria-label'), act.getAttribute('aria-expanded'), act.getAttribute('aria-controls')]).toEqual(['Review the board', 'false', 'plan-fy-open-board']);
    act.click();
    const panel = band.querySelector<HTMLElement>('#plan-fy-open-board')!;
    expect([panel.previousElementSibling === h.fyRow('board'), act.getAttribute('aria-expanded'), act.getAttribute('aria-label')]).toEqual([true, 'true', 'Hide the board']);
    expect(panel.querySelector('.plan-board')).not.toBeNull();
    expect(h.$('#plan-deck-layer').hidden).toBe(true);
    // Not embedded in a deck: the board says its own question.
    expect(panel.querySelector('.plan-board__question')?.textContent).toContain('How should the pantry look?');
    // Escape inside it folds it, the focus back on the row's button.
    panel.querySelector<HTMLElement>('button')!.focus();
    panel.querySelector<HTMLElement>('button')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect([band.querySelector('#plan-fy-open-board'), document.activeElement === act, act.getAttribute('aria-expanded')]).toEqual([null, true, 'false']);
  });

  it('keeps the focus through a read on a FOR YOU row\'s button and the end card\'s, or in the band when its row went', async () => {
    const h = harness();
    const board = card('board-layout', 1, {
      card: {
        kind: 'options', question: 'How should the pantry look?', context: 'Look.', tag: null,
        options: [{ id: 'list', label: 'A list', consequence: 'One row each.' }, { id: 'grid', label: 'A grid', consequence: 'Cards.' }],
        recommendedOption: 'list', recommendation: 'A list.', keep: null, board: { releases: [] },
      },
    });
    agreedPlan(h, [board, card('sign-in', 2)]);
    await h.view.start();
    const read = async (questions?: readonly PlanViewQuestionJson[]): Promise<void> => {
      if (questions !== undefined) h.views.set(PLAN, { ...h.views.get(PLAN)!, questions: [...questions] });
      h.stream().onEvent({ type: 'plan' });
      await h.settle();
      h.forYou();
    };
    h.forYou();
    const reviewBoard = (): HTMLButtonElement => h.fyRow('board')!.querySelector<HTMLButtonElement>('.plan-fy__act')!;
    const was = reviewBoard();
    was.focus();
    // A read and a fresh snapshot draw the row again in place: the same
    // button keeps the focus.
    await read();
    expect([reviewBoard() === was, document.activeElement === was]).toEqual([true, true]);
    // The board is answered in another tab: its row goes, and the focus
    // stays in the band, on its first button.
    await read([{ ...board, status: 'answered', answer: { kind: 'option', optionId: 'list' }, answeredBy: 'owner', answeredAt: 't' }, card('sign-in', 2)]);
    expect([h.fyRow('board'), document.activeElement === h.fyRow('questions')!.querySelector('.plan-fy__act')]).toEqual([null, true]);
    // The end card: its Answer the deck is drawn again with each read.
    h.$<HTMLButtonElement>('#plan-tab-build').click();
    h.$<HTMLButtonElement>('#plan-chapter-next').click();
    const answer = (): HTMLButtonElement => h.$<HTMLButtonElement>('#plan-end-waiting button');
    answer().focus();
    await read();
    expect([h.text('#plan-end-waiting'), document.activeElement === answer()]).toEqual(['1 question waits on you: Question sign-in?Answer the deck', true]);
    // Nothing waits any more: its button goes, and the end card takes the focus.
    await read([]);
    expect(document.activeElement).toBe(h.$('#plan-chapter-end'));
  });

  it('draws FOR YOU as one dashed line when nothing waits, with no button, and not at all before BUILD\'s rows are known', async () => {
    const h = harness();
    agreedPlan(h, []);
    await h.view.start();
    expect(h.forYouRoot.hidden).toBe(true);
    h.forYou();
    expect([h.forYouRoot.hidden, h.forYouRoot.dataset['state'], h.forYouRoot.dataset['count'], h.text('#plan-fy-headline')]).toEqual([false, 'clear', '0', 'Nothing waits on you in Pantry Pal']);
    expect(h.forYouRoot.querySelectorAll('.plan-fy__row, .plan-fy__act')).toHaveLength(0);
    // Another plan's row: a quiet link to BUILD, not a row here.
    h.forYou(ownerRowsOf(boardPlanOf(h.views.get(PLAN)!, { id: 'plan-0000000000ee', name: 'Elsewhere', openQuestions: 1, oldestWaitingAt: 't' })));
    expect([h.forYouRoot.dataset['state'], h.text('.plan-fy__more')]).toEqual(['clear', '· 1 in BUILD ›']);
  });

  it('ends on a card that says what waits and how the build plan stands, each with its way there', async () => {
    const h = harness();
    agreedPlan(h);
    await h.view.start();
    h.$<HTMLButtonElement>('#plan-tab-build').click();
    expect(h.text('#plan-chapter-next')).toBe('Finish ›');
    h.$<HTMLButtonElement>('#plan-chapter-next').click();
    expect(h.$('#plan-chapter-end').hidden).toBe(false);
    expect(document.activeElement).toBe(h.$('#plan-chapter-end'));
    expect(h.text('#plan-end-waiting')).toBe('3 questions wait on you.Answer the deck');
    expect(h.$('#plan-end-waiting').dataset['tone']).toBe('wait');
    expect(h.text('#plan-end-build')).toBe('Build plan · next up.See the build plan');
    h.$('#plan-end-build').querySelector<HTMLButtonElement>('button')!.click();
    expect(h.$('#plan-chapter-end').hidden).toBe(true);
    expect(onScreen(h)).toBe('build');
  });

  it('turns "R2" in Margo\'s words into a link that opens Requirements at it, for a requirement the Blueprint has', async () => {
    const h = harness();
    agreedPlan(h, []);
    h.conversations.set(PLAN, [msg(1, 'owner', 'Faster?'), msg(2, 'planner', 'I tightened R2 to a minute. R9 is not a thing, and `R1` is code.')]);
    await h.view.start();
    const links = [...h.root.querySelectorAll<HTMLButtonElement>('#plan-log .plan-msg__place')];
    expect(links.map((link) => [link.textContent, link.dataset['requirement'], link.title])).toEqual([['R2', 'R2', 'See R2 in Requirements']]);
    expect(onScreen(h)).toBe('idea');
    links[0]!.click();
    expect(onScreen(h)).toBe('requirements');
    expect(document.activeElement).toBe(h.$('.plan-bp__req[data-id="R2"]'));
    expect(h.$('.plan-bp__req[data-id="R2"]').classList.contains('plan-chapter__flash')).toBe(true);
    // A read that draws Requirements again (a note from another tab) keeps
    // the focus on R2 (review 2026-12-19, planui #2).
    const view = h.views.get(PLAN)!;
    h.views.set(PLAN, { ...view, notes: [{ id: 'N1', from: 'owner', finding: null, research: null, text: 'x', on: { part: 'section', key: 'what', quote: null, occurrence: null, revision: 3 }, status: 'draft', addedAt: 't', sent: null, closing: null, earlier: [] }] });
    h.stream().onEvent({ type: 'plan' });
    await h.settle();
    expect([document.activeElement === h.$('.plan-bp__req[data-id="R2"]'), onScreen(h)]).toEqual([true, 'requirements']);
  });

  it('lets the chapters\' watch and a lit spot\'s timer go when another plan is shown: no timer is left behind', async () => {
    vi.useFakeTimers();
    try {
      const h = harness();
      agreedPlan(h, []);
      h.conversations.set(PLAN, [msg(1, 'owner', 'Faster?'), msg(2, 'planner', 'I tightened R2 to a minute.')]);
      await h.view.start();
      // The chat's "5 min ago" tick runs while her reply is shown.
      const ticking = vi.getTimerCount();
      h.$<HTMLButtonElement>('#plan-log .plan-msg__place').click();
      const lit = h.$('.plan-bp__req[data-id="R2"]');
      expect([vi.getTimerCount(), lit.classList.contains('plan-chapter__flash')]).toEqual([ticking + 1, true]);
      const disconnect = vi.spyOn(MutationObserver.prototype, 'disconnect');
      h.router.go(OTHER, true);
      await h.view.show(OTHER);
      expect([vi.getTimerCount(), lit.classList.contains('plan-chapter__flash'), disconnect.mock.calls.length]).toEqual([0, false, 1]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows a phone Margo\'s log at its end when the switch brings her back or the log changes size, unless the owner had scrolled up', async () => {
    // The log as a browser lays it out: no box while the switch shows the
    // Blueprint, and a scroll position the browser keeps within the box.
    const observers: { readonly callback: ResizeObserverCallback; readonly watched: Element[] }[] = [];
    class FakeResizeObserver {
      private readonly entry: { readonly callback: ResizeObserverCallback; readonly watched: Element[] };
      constructor(callback: ResizeObserverCallback) {
        this.entry = { callback, watched: [] };
        observers.push(this.entry);
      }
      observe(target: Element): void { this.entry.watched.push(target); }
      unobserve(): void {}
      disconnect(): void { this.entry.watched.length = 0; }
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    try {
      const h = harness();
      agreedPlan(h, []);
      const panes = h.$('.plan-room__panes');
      const log = h.$('.plan-talk__log');
      let height = 400;
      let box = 100;
      let scrollTop = 0;
      const shown = (): boolean => panes.dataset['view'] === 'talk';
      Object.defineProperty(log, 'clientHeight', { configurable: true, get: () => (shown() ? box : 0) });
      Object.defineProperty(log, 'scrollHeight', { configurable: true, get: () => (shown() ? height : 0) });
      Object.defineProperty(log, 'scrollTop', {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => { scrollTop = Math.max(0, Math.min(value, log.scrollHeight - log.clientHeight)); },
      });
      const fromEnd = (): number => height - scrollTop - box;
      const resized = (): void => {
        for (const observer of observers.filter((entry) => entry.watched.includes(log))) observer.callback([], observer as unknown as ResizeObserver);
      };
      await h.view.start();
      expect(panes.dataset['view']).toBe('doc');
      // The plan opened on the Blueprint: her log was never laid out.
      h.$<HTMLButtonElement>('#plan-show-talk').click();
      expect([fromEnd(), h.$('.plan-talk__jump-row').hidden]).toEqual([0, true]);
      // Her reply lands while the Blueprint shows: back on Margo, it is in view.
      h.$<HTMLButtonElement>('#plan-show-doc').click();
      height = 700;
      h.conversations.get(PLAN)!.push(msg(4, 'planner', 'New reply here.'));
      h.stream().onEvent({ type: 'plan' });
      await h.settle();
      h.$<HTMLButtonElement>('#plan-show-talk').click();
      expect([fromEnd(), h.$('.plan-talk__jump-row').hidden]).toEqual([0, true]);
      // The keyboard comes up and the log's box shrinks: it stays at its end.
      box = 60;
      resized();
      expect(fromEnd()).toBe(0);
      // An owner who scrolled up keeps their place, and ↓ Latest shows.
      box = 100;
      scrollTop = 500;
      log.dispatchEvent(new Event('scroll'));
      scrollTop = 200;
      log.dispatchEvent(new Event('scroll'));
      h.$<HTMLButtonElement>('#plan-show-doc').click();
      log.dispatchEvent(new Event('scroll'));
      h.$<HTMLButtonElement>('#plan-show-talk').click();
      resized();
      expect([scrollTop, h.$('.plan-talk__jump-row').hidden]).toEqual([200, false]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('counts on a phone\'s Margo switch her replies that land while the Blueprint shows, as Gru\'s button does, until Margo is shown', async () => {
    const phone = vi.spyOn(window, 'matchMedia').mockImplementation((query: string) => ({
      matches: query === '(max-width: 1099px)', media: query, onchange: null,
      addEventListener: () => undefined, removeEventListener: () => undefined, addListener: () => undefined, removeListener: () => undefined, dispatchEvent: () => false,
    }) as MediaQueryList);
    const h = harness();
    agreedPlan(h, []);
    await h.view.start();
    const talk = h.$<HTMLButtonElement>('#plan-show-talk');
    const badge = (): [string | undefined, boolean, string] => [talk.dataset['unread'], talk.querySelector<HTMLElement>('.plan-switch__badge')!.hidden, talk.textContent ?? ''];
    // What she said before the plan was shown is not new.
    expect(badge()).toEqual(['0', true, PLANNER_NAME]);
    const reply = async (id: number, author: PlanMessageJson['author'] = 'planner'): Promise<void> => {
      h.conversations.get(PLAN)!.push(msg(id, author, `Reply ${id}.`));
      h.stream().onEvent({ type: 'plan' });
      await h.settle();
    };
    await reply(10);
    await reply(11, 'notice');
    await reply(12);
    expect(badge()).toEqual(['2', false, `${PLANNER_NAME}2, 2 new replies`]);
    talk.click();
    expect(badge()).toEqual(['0', true, PLANNER_NAME]);
    // Shown on Margo, a reply is read where it lands.
    await reply(13);
    expect(badge()[0]).toBe('0');
    // Two panes side by side: every reply is in view.
    h.$<HTMLButtonElement>('#plan-show-doc').click();
    phone.mockImplementation((query: string) => ({ matches: false, media: query } as MediaQueryList));
    await reply(14);
    expect(badge()[0]).toBe('0');
  });

  it('shows a phone one pane at a time by its Margo | Blueprint switch: the Blueprint, or Margo while there is none', async () => {
    const h = harness();
    agreedPlan(h, []);
    h.conversations.set(PLAN, [msg(1, 'owner', 'Both phones?'), msg(2, 'planner', 'Yes: see R1.')]);
    await h.view.start();
    const panes = h.$('.plan-room__panes');
    const pressed = (): string[] => [...h.root.querySelectorAll<HTMLElement>('#plan-switch [aria-pressed="true"]')].map((button) => button.id);
    expect(h.$('#plan-switch').hidden).toBe(false);
    expect([panes.dataset['view'], pressed()]).toEqual(['doc', ['plan-show-doc']]);
    h.$<HTMLButtonElement>('#plan-show-talk').click();
    expect([panes.dataset['view'], pressed()]).toEqual(['talk', ['plan-show-talk']]);
    // A link into the Blueprint shows it.
    h.$<HTMLButtonElement>('#plan-log .plan-msg__place').click();
    expect([panes.dataset['view'], pressed(), onScreen(h)]).toEqual(['doc', ['plan-show-doc'], 'requirements']);
    // A plan with no Blueprint yet opens on Margo.
    h.router.go(OTHER, true);
    await h.view.show(OTHER);
    expect([panes.dataset['view'], pressed()]).toEqual(['talk', ['plan-show-talk']]);
  });
});

describe('BUILD\'s layout on PLAN (owner 2026-12-20)', () => {
  it('from 1100px FOR YOU heads the right column, after Margo and BUILD\'s boundary and before the Blueprint; under 1100px, or with no plan on screen, it is above the room; what had the focus in it keeps it as it moves', async () => {
    let wide = true;
    const changed: ((event: MediaQueryListEvent) => void)[] = [];
    vi.spyOn(window, 'matchMedia').mockImplementation((query: string) => ({
      matches: query === '(max-width: 1099px)' ? !wide : false, media: query, onchange: null,
      addEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) => {
        if (query === '(max-width: 1099px)') changed.push(listener);
      },
      removeEventListener: () => undefined, addListener: () => undefined, removeListener: () => undefined, dispatchEvent: () => false,
    }) as unknown as MediaQueryList);
    const resize = (to: boolean): void => {
      wide = to;
      for (const listener of changed) listener({ matches: !to } as MediaQueryListEvent);
    };
    const h = harness();
    // No plan on screen yet: above the room.
    expect(h.forYouRoot.nextElementSibling).toBe(h.root);
    await h.view.start();
    h.forYou();
    const panes = h.$('.plan-room__panes');
    expect([...panes.children].map((child) => child.id)).toEqual(['plan-talk', 'plan-splitter', 'plan-for-you', 'plan-doc']);
    // BUILD's chat boundary: its role, words and key stop.
    const splitter = h.$('#plan-splitter');
    expect(['role', 'aria-orientation', 'aria-label', 'title', 'tabindex'].map((name) => splitter.getAttribute(name)))
      .toEqual(['separator', 'vertical', `Resize ${PLANNER_NAME}'s pane`, 'Drag to resize · double-click to reset', '0']);
    const act = h.fyRow('questions')!.querySelector<HTMLButtonElement>('.plan-fy__act')!;
    act.focus();
    resize(false);
    expect([h.forYouRoot.nextElementSibling === h.root, panes.contains(h.forYouRoot), document.activeElement === act]).toEqual([true, false, true]);
    resize(true);
    expect([h.forYouRoot.nextElementSibling === h.$('#plan-doc'), document.activeElement === act]).toEqual([true, true]);
  });
});

describe('moving between the questions on the Plan page (#820)', () => {
  const boardCard = (key: string, seq: number, asked: string): PlanViewQuestionJson => card(key, seq, {
    card: {
      kind: 'options', question: asked, context: 'Look.', tag: null,
      options: [{ id: 'list', label: 'A list', consequence: 'One row each.' }, { id: 'grid', label: 'A grid', consequence: 'Cards.' }],
      recommendedOption: 'list', recommendation: 'A list.', keep: null, board: { releases: [] },
    },
  });
  const withCards = (h: ReturnType<typeof harness>, questions: readonly PlanViewQuestionJson[]): void => {
    h.views.set(PLAN, { ...h.views.get(PLAN)!, questions: [...questions] });
  };
  const LAYOUT = boardCard('layout', 1, 'Which layout?');
  const COLOR = boardCard('color', 2, 'Which color?');
  const TYPE = boardCard('type', 3, 'Which type?');

  it('FOR YOU\'s "more questions" row, and its link, open the deck at the first question with no row of its own', async () => {
    const pressed = deckDouble();
    const h = harness({ mountDeck: pressed.mount });
    withCards(h, [LAYOUT, COLOR, TYPE]);
    await h.view.start();
    h.view.setOwnerRows(ownerRowsOf(boardPlanOf(h.views.get(PLAN)!)));
    const row = h.fyRow('questions')!;
    expect(row.textContent).toContain('Margo has 2 more questions');
    row.querySelector<HTMLButtonElement>('.plan-fy__act')!.click();
    expect(pressed.mounts.map((mount) => mount.options.startAt)).toEqual(['color']);
    document.body.replaceChildren();

    const linked = deckDouble();
    const from = harness({ mountDeck: linked.mount, deckAsked: true });
    withCards(from, [LAYOUT, COLOR, TYPE]);
    await from.view.start();
    expect(linked.mounts.map((mount) => mount.options.startAt)).toEqual(['color']);
  });

  it('keeps a board\'s choice, note and words for another take across a jump, and stays on a board while it is sent', async () => {
    const h = harness({ mountDeck: mountPlanDeck, cardAsked: 'layout' });
    withCards(h, [LAYOUT, COLOR]);
    await h.view.start();
    await h.settle();
    const layer = h.$('#plan-deck-layer');
    const asked = (): string | null => layer.querySelector('.plan-deck__question')!.textContent;
    const dot = (index: number): HTMLButtonElement => layer.querySelectorAll<HTMLButtonElement>('.plan-deck__dot')[index]!;
    const field = <T extends HTMLElement>(name: string): T => layer.querySelector<T>(`.plan-board__${name}`)!;
    const write = (node: HTMLInputElement | HTMLTextAreaElement, words: string): void => {
      node.value = words;
      node.dispatchEvent(new Event('input', { bubbles: true }));
    };
    layer.querySelectorAll<HTMLButtonElement>('.plan-board__pick')[1]!.click();
    write(field<HTMLTextAreaElement>('note'), 'Easier for Sam.');
    write(field<HTMLInputElement>('ask-box'), 'A darker one');
    dot(1).click();
    expect(asked()).toBe('Which color?');
    expect(field<HTMLInputElement>('ask-box').value).toBe('');
    dot(0).click();
    expect(asked()).toBe('Which layout?');
    expect([field<HTMLTextAreaElement>('note').value, field<HTMLInputElement>('ask-box').value]).toEqual(['Easier for Sam.', 'A darker one']);
    expect(layer.querySelectorAll('.plan-board__pick')[1]!.getAttribute('aria-checked')).toBe('true');

    // The words are on their way: no other question comes up until they are.
    let sent: () => void = () => undefined;
    const say = h.client.say.getMockImplementation()!;
    h.client.say.mockImplementationOnce(async (...args) => {
      await new Promise<void>((done) => { sent = done; });
      return say(...args);
    });
    field<HTMLButtonElement>('ask').click();
    await h.settle();
    dot(1).click();
    expect([asked(), dot(1).getAttribute('aria-disabled')]).toEqual(['Which layout?', 'true']);
    sent();
    await h.settle();
    dot(1).click();
    expect(asked()).toBe('Which color?');
    dot(0).click();
    expect(field<HTMLInputElement>('ask-box').value).toBe('');
  });
});
