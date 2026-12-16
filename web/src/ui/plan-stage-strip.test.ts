// @vitest-environment happy-dom

/**
 * "Where this stands" in the Plan room (#693 phase 2), and the deck the
 * board's "Open the deck" asks for (`/plan/<id>?deck=1`): it opens after
 * the plan's first read, once, and only when a card of that plan waits.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PlanBlueprintJson, PlanStreamEventJson, PlanSummaryJson, PlanViewJson, PlanViewQuestionJson } from '../lib/plan-client.js';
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
    },
  } as unknown as PlanBlueprintJson;
}

function view(questions: readonly PlanViewQuestionJson[], blueprint: PlanBlueprintJson | null = documentRevision('drafting'), status: 'planning' | 'archived' = 'planning'): PlanViewJson {
  return { plan: { ...record(PLAN, 'Pantry Pal', status), blueprintRevision: blueprint === null ? 0 : 1 }, blueprint, questions, marks: [] };
}

const rowsOf = (plan: PlanViewJson): string[] =>
  planStageRows(plan).map((row) => `${row.label}:${row.state}:${row.chip === null ? '-' : `${row.chip.text}/${row.chip.tone}`}`);

describe('where this stands', () => {
  it('names each moment with what it holds: drafting, the cards for you, agreed, and Build plan not yet', () => {
    // Shape: Margo drafts, no card waits.
    expect(rowsOf(view([]))).toEqual(['Shape:now:drafting/work', 'Decide:next:nothing yet/dash', 'Build plan:next:not yet/dash']);
    // Back in Shape after the cards were answered.
    expect(rowsOf(view([card('a', 'answered'), card('b', 'answered'), card('c', 'withdrawn')]))).toEqual([
      'Shape:now:drafting/work', 'Decide:next:2 answered/dash', 'Build plan:next:not yet/dash',
    ]);
    // Decide: cards wait, parked ones too; Shape has a draft behind it.
    expect(rowsOf(view([card('a'), { ...card('b'), parkedAt: '2026-12-16T10:09:00.000Z' }, card('c', 'answered')]))).toEqual([
      'Shape:done:drafted/done', 'Decide:now:2 for you/alert', 'Build plan:next:not yet/dash',
    ]);
    // Decide with no Blueprint drawn yet: nothing true to say about Shape.
    expect(rowsOf(view([card('a')], null))).toEqual(['Shape:done:-', 'Decide:now:1 for you/alert', 'Build plan:next:not yet/dash']);
    // Build plan: agreed, and the hand-off is not built yet.
    expect(rowsOf(view([card('a', 'answered')], documentRevision('agreed')))).toEqual([
      'Shape:done:agreed/done', 'Decide:done:1 answered/done', 'Build plan:now:not yet/dash',
    ]);
    expect(rowsOf(view([], documentRevision('agreed')))).toEqual(['Shape:done:agreed/done', 'Decide:done:nothing to decide/dash', 'Build plan:now:not yet/dash']);
    // An archived plan's open cards take no answer: listed, never coral.
    expect(rowsOf(view([card('a')], documentRevision('drafting'), 'archived'))).toEqual([
      'Shape:done:drafted/done', 'Decide:now:1 left open/quiet', 'Build plan:next:not yet/dash',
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
    [OTHER, { plan: record(OTHER, 'Invoice export'), blueprint: null, questions: [], marks: [] }],
  ]);
  const mounts: PlanDeckOptions[] = [];
  const mountDeck: PlanDeckMount = (root, deckOptions) => {
    mounts.push(deckOptions);
    root.append(Object.assign(document.createElement('div'), { className: 'plan-deck__card', tabIndex: -1 }));
    return { update: vi.fn(), destroy: vi.fn(), drafts: () => ({}), notices: () => ({}), asked: vi.fn() };
  };
  const view$ = vi.fn(async (planId: string) => views.get(planId)!);
  const client = {
    list: vi.fn(async () => [...views.values()].map((entry) => entry.plan)),
    view: view$,
    messages: vi.fn(async () => ({ messages: [], turn: { state: 'idle' as const, partial: '' }, owed: 0 })),
    stream: vi.fn((_planId: string, _onEvent: (event: PlanStreamEventJson) => void, _signal: AbortSignal) => new Promise<void>(() => undefined)),
  };
  let path: string | null = options.path === undefined ? PLAN : options.path;
  const router = { current: () => path, go: vi.fn((planId: string) => { path = planId; }), listen: vi.fn() };
  const root = document.createElement('div');
  const pickerRoot = document.createElement('div');
  document.body.append(pickerRoot, root);
  const page = new PlanRoomView({
    root,
    pickerRoot,
    client: client as unknown as PlanRoomClient,
    router,
    storage: { getItem: () => null, setItem: () => undefined },
    mountDeck,
    onUnauthorized: vi.fn(),
    reconnectDelaysMs: [0],
    ...(options.deckAsked === undefined ? {} : { deckAsked: options.deckAsked }),
  });
  return { page, root, mounts, views, view$ };
}

describe('the Plan room page: the strip and the deck the address asks for', () => {
  it('draws "Where this stands" at the top of what waits on the owner, and follows each read', async () => {
    const r = room();
    await r.page.start();
    const strip = r.root.querySelector<HTMLElement>('#plan-stage')!;
    expect(strip.parentElement?.id).toBe('plan-side');
    expect(strip.parentElement?.firstElementChild).toBe(strip);
    expect(strip.getAttribute('aria-labelledby')).toBe('plan-stage-head');
    expect(r.root.querySelector('#plan-stage-head')?.textContent).toBe('Where this stands');
    const steps = (): string[] =>
      [...strip.querySelectorAll<HTMLElement>('.plan-stage__step')].map(
        (step) => `${step.dataset['step']}:${step.dataset['state']}:${step.getAttribute('aria-current') ?? ''}:${step.querySelector<HTMLElement>('.plan-stage__chip')?.dataset['tone'] ?? ''}:${step.textContent}`,
      );
    expect(steps()).toEqual(['shape:done::done:Shapedrafted', 'decide:now:step:alert:Decide2 for you', 'build:next::dash:Build plannot yet']);
    expect(strip.querySelector('.plan-stage__dot')?.getAttribute('aria-hidden')).toBe('true');
    // Both cards answered: back to Shape, on the next read.
    r.views.set(PLAN, view([card('data-storage', 'answered'), card('sign-in', 'answered')]));
    await r.page.show(PLAN);
    expect(steps()).toEqual(['shape:now:step:work:Shapedrafting', 'decide:next::dash:Decide2 answered', 'build:next::dash:Build plannot yet']);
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
  });
});
