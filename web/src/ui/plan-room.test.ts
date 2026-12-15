// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PlanClientError,
  type PlanAnswerJson,
  type PlanConversationJson,
  type PlanMessageJson,
  type PlanQuestionJson,
  type PlanStreamEventJson,
  type PlanSummaryJson,
  type PlanViewJson,
} from '../lib/plan-client.js';
import {
  LAST_PLAN_KEY,
  PLANNER_NAME,
  PlanRoomView,
  planIdFromPath,
  planPath,
  waitingQuestions,
  type PlanDeckMount,
  type PlanDeckOptions,
  type PlanRoomClient,
} from './plan-room.js';

afterEach(() => {
  document.body.replaceChildren();
  document.body.className = '';
});

const PLAN = 'plan-0000000000a1';
const OTHER = 'plan-0000000000b2';

function summary(id: string, name: string, openQuestions = 0): PlanSummaryJson {
  return { id, name, repo: null, status: 'planning', blueprintRevision: 0, createdAt: '2026-12-15T10:00:00.000Z', updatedAt: '2026-12-15T10:00:00.000Z', openQuestions };
}

function card(key: string, seq: number, extra: Partial<PlanQuestionJson> = {}): PlanQuestionJson {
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
    ...extra,
  };
}

function msg(id: number, author: PlanMessageJson['author'], body: string, questionKey: string | null = null): PlanMessageJson {
  return { id, planId: PLAN, author, questionKey, createdAt: '2026-12-15T10:00:00.000Z', deliveredAt: null, body };
}

interface OpenStream {
  readonly planId: string;
  readonly onEvent: (event: PlanStreamEventJson) => void;
  readonly signal: AbortSignal;
  readonly end: () => void;
  readonly fail: (error: unknown) => void;
}

function harness(options: { path?: string | null; mountDeck?: PlanDeckMount | null; stored?: string } = {}) {
  const views = new Map<string, PlanViewJson>([
    [PLAN, {
      plan: { ...summary(PLAN, 'Pantry Pal'), blueprintRevision: 3 },
      blueprint: { planId: PLAN, revision: 3, createdAt: 't', body: '# Pantry Pal\n\n## Requirements\n\n- **R1** Both phones agree.' },
      questions: [
        card('data-storage', 1),
        card('sign-in', 2, { card: { kind: 'keep', question: 'How do you sign in?', context: 'c', tag: 'cheap to change', options: [], recommendedOption: null, recommendation: 'r', keep: 'Emailed link' } }),
        card('parked-one', 3, { parkedAt: '2026-12-15T11:00:00.000Z' }),
        card('done', 4, { status: 'answered', answer: { kind: 'option', optionId: 'local' }, note: 'keep it cheap', answeredBy: 'planner', answeredAt: 't' }),
        card('gone', 5, { status: 'withdrawn' }),
      ],
    }],
    [OTHER, { plan: summary(OTHER, 'Invoice export'), blueprint: null, questions: [] }],
  ]);
  const conversations = new Map<string, PlanMessageJson[]>([
    [PLAN, [msg(1, 'owner', 'A pantry app <b>for us</b>'), msg(2, 'planner', 'Got it. **Two** questions.'), msg(3, 'notice', 'Margo stopped before she finished.')]],
    [OTHER, []],
  ]);
  let owed = 0;
  let nextId = 10;
  const streams: OpenStream[] = [];
  const client = {
    list: vi.fn(async () => [summary(PLAN, 'Pantry Pal', 2), summary(OTHER, 'Invoice export')]),
    create: vi.fn(async (input: { name: string; repo?: string | null }) => {
      const id = 'plan-0000000000c3';
      views.set(id, { plan: { ...summary(id, input.name), repo: input.repo ?? null }, blueprint: null, questions: [] });
      conversations.set(id, []);
      return views.get(id)!.plan;
    }),
    view: vi.fn(async (planId: string) => {
      const view = views.get(planId);
      if (view === undefined) throw new PlanClientError('plan_not_found', 'no such plan', 404);
      return view;
    }),
    messages: vi.fn(async (planId: string, after?: number): Promise<PlanConversationJson> => ({
      messages: (conversations.get(planId) ?? []).filter((message) => message.id > (after ?? 0)),
      turn: { state: 'idle', partial: '' },
      owed,
    })),
    say: vi.fn(async (planId: string, text: string, questionKey?: string | null) => {
      const message = { ...msg(nextId++, 'owner', text, questionKey ?? null), planId };
      conversations.get(planId)!.push(message);
      return { message, turn: { state: 'thinking' as const, partial: '' } };
    }),
    retry: vi.fn(async () => ({ state: 'queued' as const, partial: '' })),
    answer: vi.fn(async (planId: string, key: string, _input: { answer: PlanAnswerJson; note?: string | null; cardRevision: number }) => views.get(planId)!.questions.find((question) => question.key === key)!),
    park: vi.fn(async (planId: string, key: string) => views.get(planId)!.questions.find((question) => question.key === key)!),
    repositories: vi.fn(async () => [{ name: 'shop', displayName: 'Shop app' }]),
    stream: vi.fn((planId: string, onEvent: (event: PlanStreamEventJson) => void, signal: AbortSignal) =>
      new Promise<void>((resolve, reject) => {
        streams.push({ planId, onEvent, signal, end: resolve, fail: reject });
      })),
  };
  let path: string | null = options.path === undefined ? PLAN : options.path;
  const router = {
    current: () => path,
    go: vi.fn((planId: string, _replace: boolean) => { path = planId; }),
    listen: vi.fn(),
  };
  const store = new Map<string, string>(options.stored === undefined ? [] : [[LAST_PLAN_KEY, options.stored]]);
  const storage = { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value); } };
  const root = document.createElement('div');
  const pickerRoot = document.createElement('div');
  document.body.append(pickerRoot, root);
  const onUnauthorized = vi.fn();
  const view = new PlanRoomView({
    root,
    pickerRoot,
    client: client as unknown as PlanRoomClient,
    router,
    storage,
    mountDeck: options.mountDeck === undefined ? null : options.mountDeck,
    onUnauthorized,
    reconnectDelaysMs: [0],
  });
  const $ = <T extends HTMLElement = HTMLElement>(selector: string): T => root.querySelector<T>(selector) ?? pickerRoot.querySelector<T>(selector)!;
  const text = (selector: string): string => $(selector).textContent ?? '';
  const stream = (): OpenStream => streams.at(-1)!;
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  };
  return {
    view, root, client, router, store, streams, stream, $, text, settle, onUnauthorized, views, conversations,
    setOwed: (value: number) => { owed = value; },
  };
}

describe('the Plan room page', () => {
  it('shows the plan the address names: the conversation, the Blueprint, what waits and what was decided', async () => {
    const h = harness();
    await h.view.start();
    expect(h.client.view).toHaveBeenCalledWith(PLAN);
    expect(h.store.get(LAST_PLAN_KEY)).toBe(PLAN);
    // The picker lists every plan with what waits on the owner.
    const options = [...h.$<HTMLSelectElement>('#plan-picker').options].map((option) => [option.value, option.textContent]);
    expect(options).toEqual([[PLAN, 'Pantry Pal · 2 for you'], [OTHER, 'Invoice export']]);
    expect(h.$<HTMLSelectElement>('#plan-picker').value).toBe(PLAN);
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
    expect(h.text('#plan-doc-title')).toBe('Blueprint · revision 3');
    expect(h.$('#plan-doc-body').querySelector('.md-h1')?.textContent).toBe('Pantry Pal');
    expect(h.$('#plan-doc-body').querySelector('li')?.textContent).toBe('R1 Both phones agree.');
    // Waiting on you: open cards with her pick or assumption, parked last;
    // answered ones under Decided; a withdrawn card nowhere.
    const waiting = [...h.root.querySelectorAll<HTMLElement>('#plan-waiting .plan-q')];
    expect(waiting.map((row) => row.dataset['key'])).toEqual(['data-storage', 'sign-in', 'parked-one']);
    expect(waiting[0]!.textContent).toContain(`${PLANNER_NAME}'s pick: A shared account`);
    expect(waiting[1]!.textContent).toContain(`${PLANNER_NAME} assumed: Emailed link`);
    expect(waiting[1]!.textContent).toContain('cheap to change');
    expect(waiting[2]!.textContent).toContain('parked');
    expect(h.text('#plan-waiting-count')).toBe('3 for you');
    const decided = [...h.root.querySelectorAll<HTMLElement>('#plan-decided .plan-q')];
    expect(decided.map((row) => row.textContent)).toEqual([
      `Question done?On each phone${PLANNER_NAME} recorded it from what you saidYour note: keep it cheap`,
    ]);
    expect(h.root.textContent).not.toContain('Question gone?');
    // No deck in this build: the button stays hidden.
    expect(h.$('#plan-deck-open').hidden).toBe(true);
    expect(h.stream().planId).toBe(PLAN);
  });

  it('opens the plan this browser showed last at a bare /plan, else the newest, and puts it in the address', async () => {
    const last = harness({ path: null, stored: OTHER });
    await last.view.start();
    expect(last.router.go).toHaveBeenCalledWith(OTHER, true);
    expect(last.view.shownPlanId).toBe(OTHER);
    expect(last.text('#plan-doc-body')).toContain('No Blueprint yet.');
    expect(last.text('#plan-waiting')).toBe('Nothing is waiting on you.');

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
  });

  it('switches plan from the picker: the address follows, the old stream closes', async () => {
    const h = harness();
    await h.view.start();
    const first = h.stream();
    const picker = h.$<HTMLSelectElement>('#plan-picker');
    picker.value = OTHER;
    picker.dispatchEvent(new Event('change'));
    await h.settle();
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
    expect(h.client.messages).toHaveBeenCalledWith(PLAN, 3);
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
    expect(h.client.view).toHaveBeenCalledWith(PLAN);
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

  it('opens the stream again after it drops and reads what it missed', async () => {
    const h = harness();
    await h.view.start();
    h.client.messages.mockClear();
    h.stream().end();
    await h.settle();
    expect(h.streams).toHaveLength(2);
    h.stream().onEvent({ type: 'turn', state: 'idle', partial: '' });
    await h.settle();
    expect(h.client.messages).toHaveBeenCalledWith(PLAN, 3);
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

describe('the deck on the Plan room page', () => {
  /** A test double of web/src/ui/plan-deck.ts's mountPlanDeck. */
  function deckDouble() {
    const mounts: { root: HTMLElement; options: PlanDeckOptions }[] = [];
    const update = vi.fn();
    const destroy = vi.fn();
    const mount: PlanDeckMount = (root, options) => {
      mounts.push({ root, options });
      root.append(Object.assign(document.createElement('div'), { className: 'deck-double' }));
      return { update, destroy };
    };
    return { mount, mounts, update, destroy };
  }

  it('mounts the deck with the waiting cards in deck order and the plan name', async () => {
    const deck = deckDouble();
    const h = harness({ mountDeck: deck.mount });
    await h.view.start();
    const button = h.$<HTMLButtonElement>('#plan-deck-open');
    expect(button.hidden).toBe(false);
    button.click();
    expect(deck.mounts).toHaveLength(1);
    const { options, root } = deck.mounts[0]!;
    expect(options.planName).toBe('Pantry Pal');
    expect(options.questions.map((question) => question.key)).toEqual(['data-storage', 'sign-in', 'parked-one']);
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
    h.$<HTMLButtonElement>('#plan-deck-open').click();
    const { options } = deck.mounts[0]!;
    const question = options.questions[0]!;
    const view = h.views.get(PLAN)!;
    h.views.set(PLAN, { ...view, questions: view.questions.map((entry) => entry.key === question.key ? { ...entry, status: 'answered', answer: { kind: 'option', optionId: 'shared' }, answeredBy: 'owner', answeredAt: 't' } : entry) });
    await options.onAnswer(question, { kind: 'option', optionId: 'shared' }, 'only if cheap');
    expect(h.client.answer).toHaveBeenCalledWith(PLAN, 'data-storage', { answer: { kind: 'option', optionId: 'shared' }, note: 'only if cheap', cardRevision: 1 });
    expect(deck.update).toHaveBeenLastCalledWith([expect.objectContaining({ key: 'sign-in' }), expect.objectContaining({ key: 'parked-one' })]);
    expect([...h.root.querySelectorAll<HTMLElement>('#plan-decided .plan-q')].map((row) => row.dataset['key'])).toEqual(['data-storage', 'done']);
  });

  it('rejects a refused answer with the API code after reading the card as it is now', async () => {
    const deck = deckDouble();
    const h = harness({ mountDeck: deck.mount });
    await h.view.start();
    h.$<HTMLButtonElement>('#plan-deck-open').click();
    const { options } = deck.mounts[0]!;
    h.client.answer.mockRejectedValueOnce(new PlanClientError('question_changed', 'the card was reworded', 409));
    const view = h.views.get(PLAN)!;
    h.views.set(PLAN, { ...view, questions: view.questions.map((entry) => entry.key === 'data-storage' ? { ...entry, cardRevision: 2 } : entry) });
    deck.update.mockClear();
    const error = await options.onAnswer(options.questions[0]!, { kind: 'your-call' }, null).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ code: 'question_changed' });
    expect(deck.update).toHaveBeenCalledWith(expect.arrayContaining([expect.objectContaining({ key: 'data-storage', cardRevision: 2 })]));
  });

  it('parks a card and asks about one in the plan conversation', async () => {
    const deck = deckDouble();
    const h = harness({ mountDeck: deck.mount });
    await h.view.start();
    h.$<HTMLButtonElement>('#plan-deck-open').click();
    const { options } = deck.mounts[0]!;
    await options.onPark(options.questions[1]!);
    expect(h.client.park).toHaveBeenCalledWith(PLAN, 'sign-in');
    await options.onAsk(options.questions[0]!, 'What does the server cost?');
    expect(h.client.say).toHaveBeenCalledWith(PLAN, 'What does the server cost?', 'data-storage');
    const asked = [...h.root.querySelectorAll('#plan-log .plan-msg--owner')].at(-1)!;
    expect(asked.textContent).toBe('About: Question data-storage?What does the server cost?');
  });

  it('closes the deck when another plan is shown', async () => {
    const deck = deckDouble();
    const h = harness({ mountDeck: deck.mount });
    await h.view.start();
    h.$<HTMLButtonElement>('#plan-deck-open').click();
    await h.view.show(OTHER);
    expect(deck.destroy).toHaveBeenCalledTimes(1);
    expect(h.$('#plan-deck-layer').hidden).toBe(true);
    // Nothing waits on the other plan: no deck to answer.
    expect(h.$('#plan-deck-open').hidden).toBe(true);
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
