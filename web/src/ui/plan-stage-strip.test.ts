// @vitest-environment happy-dom

/**
 * "Where this stands" in the Plan room (#693 phase 2), and the deck the
 * board's "Open the deck" asks for (`/plan/<id>?deck=1`): it opens after
 * the plan's first read, once, and only when a card of that plan waits.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { PlanClientError, type PlanBlueprintJson, type PlanStreamEventJson, type PlanSummaryJson, type PlanViewJson, type PlanViewQuestionJson } from '../lib/plan-client.js';
import type { PlanDeckOptions } from './plan-deck.js';
import { PlanRoomView, type PlanDeckMount, type PlanRoomClient } from './plan-room.js';
import { planStageRows } from './plan-stage-strip.js';

afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
  document.body.className = '';
});

const PLAN = 'plan-0000000000a1';
const OTHER = 'plan-0000000000b2';

function record(id: string, name: string, status: 'planning' | 'archived' = 'planning'): PlanSummaryJson {
  return {
    id, name, repo: null, status, blueprintRevision: 0, createdAt: '2026-12-16T10:00:00.000Z', updatedAt: '2026-12-16T10:00:00.000Z',
    openQuestions: 0, oldestWaitingAt: null, shape: null,
  };
}

function card(key: string, status: PlanViewQuestionJson['status'] = 'open'): PlanViewQuestionJson {
  return {
    planId: PLAN,
    key,
    seq: 1,
    status,
    cardRevision: 1,
    card: { kind: 'open', question: `Question ${key}?`, context: 'Why it matters.', tag: null, options: [], recommendedOption: null, recommendation: null, keep: null },
    answer: status === 'answered' ? { kind: 'text', text: 'Yes.' } : null,
    note: null,
    answeredBy: status === 'answered' ? 'owner' : null,
    askedAt: '2026-12-16T10:00:00.000Z',
    answeredAt: status === 'answered' ? '2026-12-16T10:05:00.000Z' : null,
    parkedAt: null,
    changedSinceBlueprint: false,
  } as PlanViewQuestionJson;
}

function documentRevision(shape: 'drafting' | 'agreed'): PlanBlueprintJson {
  return {
    planId: PLAN,
    revision: 1,
    createdAt: '2026-12-16T10:00:00.000Z',
    format: 2,
    document: {
      shape,
      sections: { what: 'Two people, one list.', who: 'Two people.', done: 'No doubles.', scope: 'The list.', today: null, how: null },
      requirements: [],
      assumptions: [],
      ideas: [],
      flow: null,
      build: null,
    },
  } as unknown as PlanBlueprintJson;
}

function view(questions: readonly PlanViewQuestionJson[], blueprint: PlanBlueprintJson | null = documentRevision('drafting'), status: 'planning' | 'archived' = 'planning'): PlanViewJson {
  return { plan: { ...record(PLAN, 'Pantry Pal', status), blueprintRevision: blueprint === null ? 0 : 1 }, blueprint, questions, marks: [], notes: [], unreadableNotes: 0, helpers: [], unreadableHelpers: 0, research: [], unreadableResearch: 0, researchSearch: true };
}

const rowsOf = (plan: PlanViewJson): string[] =>
  planStageRows(plan).map((row) => `${row.label}:${row.state}:${row.word}/${row.tone}`);

describe('where this stands', () => {
  it('says what each moment holds, and never more than is true', () => {
    // Before Margo draws anything: not started.
    expect(rowsOf(view([], null))).toEqual(['Shape:now:not started/dash', 'Decide:next:none waiting/dash', 'Build plan:next:not yet/dash']);
    // Shape: Margo drafts, no card waits.
    expect(rowsOf(view([]))).toEqual(['Shape:now:drafting/work', 'Decide:next:none waiting/dash', 'Build plan:next:not yet/dash']);
    // Back in Shape after the cards were answered.
    expect(rowsOf(view([card('a', 'answered'), card('b', 'answered'), card('c', 'withdrawn')]))).toEqual([
      'Shape:now:drafting/work', 'Decide:next:none waiting/dash', 'Build plan:next:not yet/dash',
    ]);
    // Decide: cards wait, parked ones too, and Margo drafts on beside them:
    // Shape is in motion, not done.
    expect(rowsOf(view([card('a'), { ...card('b'), parkedAt: '2026-12-16T10:09:00.000Z' }, card('c', 'answered')]))).toEqual([
      'Shape:going:drafting/work', 'Decide:now:2 for you/alert', 'Build plan:next:not yet/dash',
    ]);
    // Decide with no Blueprint drawn yet: Shape is not started.
    expect(rowsOf(view([card('a')], null))).toEqual(['Shape:next:not started/dash', 'Decide:now:1 for you/alert', 'Build plan:next:not yet/dash']);
    // Agreed: Build plan is the stage, next up, as the band shows it.
    expect(rowsOf(view([card('a', 'answered')], documentRevision('agreed')))).toEqual([
      'Shape:done:agreed/done', 'Decide:done:none waiting/done', 'Build plan:now:next up/work',
    ]);
    expect(rowsOf(view([], documentRevision('agreed')))).toEqual(['Shape:done:agreed/done', 'Decide:done:none waiting/done', 'Build plan:now:next up/work']);
    // An archived plan is held as it was left: its open cards take no
    // answer (listed, never coral), and nothing is in motion.
    expect(rowsOf(view([card('a')], documentRevision('drafting'), 'archived'))).toEqual([
      'Shape:held:not agreed/quiet', 'Decide:held:1 left open/quiet', 'Build plan:held:not yet/dash',
    ]);
    // A phase-1 Markdown Blueprint has no shape: Shape or Decide.
    const markdown = { planId: PLAN, revision: 1, createdAt: 't', format: 1, body: '# Pantry Pal' } as PlanBlueprintJson;
    expect(rowsOf(view([], markdown))[0]).toBe('Shape:now:drafting/work');
  });
});

/** A small Plan room: the routes it reads, a deck double, and the address. */
function room(options: { deckAsked?: boolean; path?: string | null; views?: Map<string, PlanViewJson> } = {}) {
  const views = options.views ?? new Map<string, PlanViewJson>([
    [PLAN, view([card('data-storage'), card('sign-in')])],
    [OTHER, { plan: record(OTHER, 'Invoice export'), blueprint: null, questions: [], marks: [], notes: [], unreadableNotes: 0, helpers: [], unreadableHelpers: 0, research: [], unreadableResearch: 0, researchSearch: true }],
  ]);
  const mounts: PlanDeckOptions[] = [];
  const mountDeck: PlanDeckMount = (root, deckOptions) => {
    mounts.push(deckOptions);
    root.append(Object.assign(document.createElement('div'), { className: 'plan-deck__card', tabIndex: -1 }));
    return { update: vi.fn(), destroy: vi.fn(), drafts: () => ({}), notices: () => ({}), asked: vi.fn(), sending: vi.fn() };
  };
  const view$ = vi.fn(async (planId: string) => views.get(planId)!);
  const client = {
    list: vi.fn(async () => [...views.values()].map((entry) => entry.plan)),
    view: view$,
    messages: vi.fn(async () => ({ messages: [], turn: { state: 'idle' as const, partial: '' }, owed: 0, owedAnswers: 0 })),
    // A GC with no build plan to show answers as the route does.
    build: vi.fn(async () => { throw new PlanClientError('not_found', 'no build view', 404); }),
    stream: vi.fn((_planId: string, _onEvent: (event: PlanStreamEventJson) => void, _signal: AbortSignal) => new Promise<void>(() => undefined)),
  };
  let path: string | null = options.path === undefined ? PLAN : options.path;
  const stored: string[] = [];
  const router = { current: () => path, go: vi.fn((planId: string) => { path = planId; }), all: () => false, goAll: vi.fn(), listen: vi.fn() };
  const root = document.createElement('div');
  const pickerRoot = document.createElement('div');
  document.body.append(pickerRoot, root);
  const page = new PlanRoomView({
    root,
    pickerRoot,
    client: client as unknown as PlanRoomClient,
    router,
    storage: { getItem: () => null, setItem: (key: string, value: string) => { stored.push(`${key}=${value}`); } },
    mountDeck,
    onUnauthorized: vi.fn(),
    reconnectDelaysMs: [0],
    ...(options.deckAsked === undefined ? {} : { deckAsked: options.deckAsked }),
  });
  return { page, root, mounts, views, view$, stored };
}

describe('the Plan room page: the strip and the deck the address asks for', () => {
  it('draws "Where this stands" first in the Blueprint\'s header, before what waits on the owner, and follows each read', async () => {
    const r = room();
    await r.page.start();
    const strip = r.root.querySelector<HTMLElement>('#plan-stage')!;
    // The first row of the Blueprint's header (owner ruling 2026-12-19, look C).
    expect(strip.parentElement?.classList.contains('plan-doc__row--wait')).toBe(true);
    expect(strip.parentElement?.firstElementChild).toBe(strip);
    expect(strip.getAttribute('aria-labelledby')).toBe('plan-stage-head');
    expect(r.root.querySelector('#plan-stage-head')?.textContent).toBe('Where this stands');
    expect(strip.getAttribute('role')).toBe('group');
    const steps = (): string[] =>
      [...strip.querySelectorAll<HTMLElement>('.plan-stage__step')].map(
        (step) => `${step.dataset['step']}:${step.dataset['state']}:${step.getAttribute('aria-current') ?? ''}:${step.querySelector<HTMLElement>('.plan-stage__chip')?.dataset['tone'] ?? ''}:${step.textContent}`,
      );
    expect(steps()).toEqual(['shape:going::work:Shapedrafting', 'decide:now:step:alert:Decide2 for you', 'build:next::dash:Build plannot yet']);
    expect(strip.querySelector('.plan-stage__dot')?.getAttribute('aria-hidden')).toBe('true');
    // The chips carry no hover text: their words are in the chip.
    expect(strip.querySelectorAll('[title]')).toHaveLength(0);
    // Both cards answered: back to Shape, on the next read.
    r.views.set(PLAN, view([card('data-storage', 'answered'), card('sign-in', 'answered')]));
    await r.page.show(PLAN);
    expect(steps()).toEqual(['shape:now:step:work:Shapedrafting', 'decide:next::dash:Decidenone waiting', 'build:next::dash:Build plannot yet']);
    // Agreed: Build plan is the stage, yellow and next up.
    r.views.set(PLAN, view([card('data-storage', 'answered')], documentRevision('agreed')));
    await r.page.show(PLAN);
    expect(steps()).toEqual(['shape:done::done:Shapeagreed', 'decide:done::done:Decidenone waiting', 'build:now:step:work:Build plannext up']);
    // Archived as it stood: held, no step current, nothing yellow.
    r.views.set(PLAN, { ...view([card('data-storage', 'answered')], documentRevision('agreed')), plan: { ...record(PLAN, 'Pantry Pal', 'archived'), blueprintRevision: 1 } });
    await r.page.show(PLAN);
    expect(steps()).toEqual(['shape:done::done:Shapeagreed', 'decide:done::done:Decidenone waiting', 'build:held::dash:Build plannot yet']);
    expect(strip.querySelectorAll('[aria-current]')).toHaveLength(0);
    // An archived plan that was still drafting, with a card left open.
    r.views.set(PLAN, view([card('data-storage'), card('sign-in', 'answered')], documentRevision('drafting'), 'archived'));
    await r.page.show(PLAN);
    expect(steps()).toEqual(['shape:held::quiet:Shapenot agreed', 'decide:held::quiet:Decide1 left open', 'build:held::dash:Build plannot yet']);
    expect(strip.querySelectorAll('[aria-current]')).toHaveLength(0);
    expect(strip.querySelectorAll('.plan-stage__chip[data-tone="work"], .plan-stage__chip[data-tone="alert"]')).toHaveLength(0);
  });

  it('opens the deck after the first read when the address asked for it, once, and only for the plan it names', async () => {
    const asked = room({ deckAsked: true });
    await asked.page.start();
    expect(asked.mounts).toHaveLength(1);
    expect(asked.mounts[0]?.planName).toBe('Pantry Pal');
    expect(asked.root.querySelector<HTMLElement>('#plan-deck-layer')?.hidden).toBe(false);
    // The deck took the focus, as the page's own button gives it.
    expect(document.activeElement?.className).toBe('plan-deck__card');
    // Asked once: another read of the plan does not open it again, nor
    // does away and back.
    asked.mounts[0]?.onClose();
    await asked.page.show(PLAN);
    expect(asked.mounts).toHaveLength(1);
    await asked.page.show(OTHER);
    await asked.page.show(PLAN);
    expect(asked.mounts).toHaveLength(1);
    document.body.replaceChildren();

    // Not asked: the deck waits for the owner's own tap.
    const plain = room();
    await plain.page.start();
    expect(plain.mounts).toHaveLength(0);
    document.body.replaceChildren();

    // Asked at a bare /plan: no plan is named, so no deck.
    const bare = room({ deckAsked: true, path: null });
    await bare.page.start();
    expect(bare.page.shownPlanId).toBe(PLAN);
    expect(bare.mounts).toHaveLength(0);
  });

  it('leaves the deck shut when nothing of the plan waits any more, and when the owner moved to another plan first', async () => {
    const answered = room({
      deckAsked: true,
      views: new Map([[PLAN, view([card('data-storage', 'answered')])]]),
    });
    await answered.page.start();
    expect(answered.mounts).toHaveLength(0);
    expect(answered.root.querySelector<HTMLElement>('#plan-deck-layer')?.hidden).toBe(true);
    document.body.replaceChildren();

    // An archived plan takes no answers: its deck never opens.
    const archived = room({
      deckAsked: true,
      views: new Map([[PLAN, view([card('data-storage')], documentRevision('drafting'), 'archived')]]),
    });
    await archived.page.start();
    expect(archived.mounts).toHaveLength(0);
    document.body.replaceChildren();

    // The owner picked another plan before the named one was read: the
    // deck it asked for is that plan's only.
    const moved = room({ deckAsked: true });
    const first = moved.page.start();
    await moved.page.show(OTHER);
    await first;
    await moved.page.show(PLAN);
    expect(moved.mounts).toHaveLength(0);
    document.body.replaceChildren();

    // The named plan's first read is slow and lands after the owner moved:
    // that read is stale, and the deck stays shut.
    const slow = room({ deckAsked: true });
    let release: (value: PlanViewJson) => void = () => undefined;
    const held = new Promise<PlanViewJson>((resolve) => { release = resolve; });
    slow.view$.mockImplementationOnce(() => held);
    const starting = slow.page.start();
    await vi.waitFor(() => expect(slow.view$).toHaveBeenCalledWith(PLAN));
    const moving = slow.page.show(OTHER);
    release(slow.views.get(PLAN)!);
    await Promise.all([starting, moving]);
    expect(slow.page.shownPlanId).toBe(OTHER);
    expect(slow.mounts).toHaveLength(0);
    // The stale read leaves no trace: the plan the room reopens next time
    // is the one the owner moved to.
    expect(slow.stored.at(-1)).toBe(`gru-plan-last=${OTHER}`);
    expect(slow.root.querySelector('#plan-stage [data-step="decide"] .plan-stage__chip')?.textContent).toBe('none waiting');
    // And the deck the address asked for went with the move: back on the
    // named plan, it stays shut.
    await slow.page.show(PLAN);
    expect(slow.mounts).toHaveLength(0);
  });
});
