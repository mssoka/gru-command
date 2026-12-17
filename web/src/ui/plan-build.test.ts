// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseBlueprintDocument, type BlueprintDocument } from '../../../src/plans/blueprint-doc.js';
import { BUILD_TOGETHER_NOTE, BuildPlanError, holdWords, markdownLiteral, markdownWithoutHeadings, type BuildHold } from '../../../src/plans/build-plan.js';
import { renderMarkdown } from '../lib/markdown.js';
import { exampleDocument, PANTRY_AGREED, PANTRY_BUILD, PLAN_EXAMPLES, pantryPalDocument } from '../../mock/plan-examples.js';
import { PlanClientError, type PlanBlueprintJson, type PlanRecordJson, type PlanViewQuestionJson } from '../lib/plan-client.js';
import { BUILD_HOLDS_HEAD, drawBuildPlan } from './plan-build.js';
import { blueprintSections, type BlueprintActions, type BlueprintPartHandle, type BlueprintView } from './plan-blueprint.js';

/**
 * The build plan on the Blueprint page (#693 phase 3): the order in plain
 * words, each heist with what it builds and how it is checked, and, on the
 * version that would be built from, which questions hold which heists back
 * and why.
 */

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

const agreed: BlueprintDocument = exampleDocument(PANTRY_AGREED);
const drafting: BlueprintDocument = parseBlueprintDocument(
  { ...pantryPalDocument(), build: PANTRY_BUILD },
  { previous: null, cards: [{ key: 'data-storage', status: 'open' }, { key: 'sign-in', status: 'open' }] },
);
const plan: PlanRecordJson = { id: 'plan-0123456789ab', name: 'Pantry Pal', repo: null, status: 'planning', blueprintRevision: 2, createdAt: 't', updatedAt: 't' };

function revision(n: number, document: BlueprintDocument): PlanBlueprintJson {
  return { planId: plan.id, revision: n, createdAt: `2026-12-16T10:0${n}:00.000Z`, format: 2, document };
}

/** A card of the plan: `status` and whether its answer changed since. */
function card(key: string, question: string, status: 'open' | 'answered', changedSinceBlueprint = false): PlanViewQuestionJson {
  return {
    planId: plan.id, key, seq: key.length, status, cardRevision: 1,
    card: { kind: 'open', question, context: 'c', tag: null, options: [], recommendedOption: null, recommendation: null, keep: null },
    answer: status === 'answered' ? { kind: 'your-call' } : null, note: null, answeredBy: status === 'answered' ? 'owner' : null,
    askedAt: 't', answeredAt: status === 'answered' ? 't' : null, parkedAt: null, changedSinceBlueprint,
  };
}

const whereItLives = (status: 'open' | 'answered', changed = false): PlanViewQuestionJson => card('data-storage', 'Where does the list live?', status, changed);
const signIn = (status: 'open' | 'answered'): PlanViewQuestionJson => card('sign-in', 'How do you two sign in?', status);

interface Rig {
  readonly mount: HTMLElement;
  readonly part: BlueprintPartHandle;
  view(input?: Partial<Omit<BlueprintView, 'actions'>>): BlueprintView;
  $$(selector: string): HTMLElement[];
}

function rig(older: Readonly<Record<number, PlanBlueprintJson>> = {}): Rig {
  const mount = document.createElement('div');
  document.body.append(mount);
  const actions = {
    keep: vi.fn(async () => undefined),
    star: vi.fn(async () => undefined),
    say: vi.fn(async () => undefined),
    revisions: vi.fn(async () => []),
    revision: vi.fn(async (n: number) => {
      const found = older[n];
      if (found === undefined) throw new PlanClientError('blueprint_not_found', `this plan has no Blueprint revision ${n}`, 404);
      return found;
    }),
    openDeckAt: vi.fn(),
  };
  return {
    mount,
    part: blueprintSections(mount),
    view: (input = {}) => ({ plan, blueprint: revision(2, agreed), questions: [whereItLives('answered'), signIn('answered')], marks: [], notes: [], ...input, actions: actions as unknown as BlueprintActions }),
    $$: (selector: string) => [...mount.querySelectorAll<HTMLElement>(selector)],
  };
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
const texts = (nodes: readonly Element[]): readonly string[] => nodes.map((node) => node.textContent ?? '');

describe('the Blueprint page: the build plan', () => {
  it('draws the build plan first, under How it works: the order in words, what "at the same time" means, then each heist with what it builds and how it is checked', () => {
    const r = rig();
    r.part.update(r.view());
    // Right under How it works, above the other sections.
    const block = r.$$('.plan-bp__block')[0]!;
    expect([block.dataset['block'], block.querySelector('.plan-bp__title')?.textContent]).toEqual(['build', 'Build plan']);
    expect(texts(r.$$('.plan-build__line'))).toEqual([
      'First: Shared list and Barcode scanning, at the same time.',
      'Then, at the same time:Quick add, once both are merged, because it puts what you scan on the shared list.Live updates, once Shared list is merged, because it sends each change to the list both phones share.',
      'Last: Offline ticks, once Live updates is merged, because a tick made with no signal catches up through the same updates.',
    ]);
    expect(r.$$('.plan-build__item').map((item) => item.dataset['key'])).toEqual(['quick-add', 'live-updates']);
    expect(texts(r.$$('.plan-build__note'))).toEqual([BUILD_TOGETHER_NOTE]);
    expect(r.$$('.plan-build__heist').map((heist) => [heist.dataset['key'], heist.querySelector('.plan-build__covers')?.textContent])).toEqual([
      ['shared-list', 'Builds R1'], ['barcode-scanning', 'Builds R3'], ['quick-add', 'Builds R3'], ['live-updates', 'Builds R2'], ['offline-ticks', 'Builds R4'],
    ]);
    const quick = r.$$('.plan-build__heist[data-key="quick-add"]')[0]!;
    expect(quick.querySelector('.plan-build__goal')?.textContent).toBe('Adding something takes one scan or a few typed letters, and it lands on the shared list.');
    expect(quick.querySelector('.plan-build__done')?.textContent).toBe('Done when:One scan puts oat milk on the list both phones show.');
    // Agreed, with every card answered as it was drawn: nothing holds it.
    expect(r.$$('.plan-build__holds')).toEqual([]);
    expect(r.$$('.plan-build__waits')).toEqual([]);
    expect(r.$$('.plan-build__state')).toEqual([]);
    // No build plan, no block.
    r.part.update(r.view({ blueprint: revision(3, exampleDocument(PLAN_EXAMPLES[0]!)), plan: { ...plan, blueprintRevision: 3 } }));
    expect(r.$$('[data-block="build"]')).toEqual([]);
  });

  it('leaves the build plan out of the sections when the waves view draws it above How it works', () => {
    const r = rig();
    r.part.update(r.view({ buildDrawn: true }));
    expect(r.$$('[data-block="build"]')).toEqual([]);
    expect(r.$$('.plan-bp__block').length).toBeGreaterThan(0);
  });

  it('says which questions hold which heists back and why, marks those heists, and calls a drafting build plan a draft', () => {
    const r = rig();
    r.part.update(r.view({ blueprint: revision(2, drafting), questions: [whereItLives('open'), signIn('open')] }));
    expect(texts(r.$$('.plan-build__state'))).toEqual(['A draft: Margo can still change it until you agree the Blueprint.']);
    const holds = r.$$('.plan-build__holds')[0]!;
    expect([holds.getAttribute('role'), holds.getAttribute('aria-label'), holds.querySelector('.plan-build__holds-head')?.textContent]).toEqual(['group', BUILD_HOLDS_HEAD, BUILD_HOLDS_HEAD]);
    expect(r.$$('.plan-build__hold').map((hold) => [hold.dataset['key'], hold.dataset['reason'], hold.textContent])).toEqual([
      ['data-storage', 'waiting', '“Where does the list live?” waits for your answer. Margo isn\'t sure yet how “It goes on the shared list” works, so it holds Shared list.'],
      ['sign-in', 'waiting', '“How do you two sign in?” waits for your answer. Margo isn\'t sure yet how “You add oat milk” works, so it holds Barcode scanning and Quick add.'],
    ]);
    expect(r.$$('.plan-build__waits').map((chip) => [chip.closest<HTMLElement>('.plan-build__heist')?.dataset['key'], chip.textContent])).toEqual([
      ['shared-list', 'Waits on you'], ['barcode-scanning', 'Waits on you'], ['quick-add', 'Waits on you'],
    ]);
  });

  it('says what holds the build plan only on the latest version of a plan still being planned', async () => {
    const r = rig({ 1: revision(1, drafting) });
    const waiting = [whereItLives('open'), signIn('open')];
    r.part.update(r.view({ blueprint: revision(2, drafting), questions: waiting }));
    expect(r.$$('.plan-build__hold')).toHaveLength(2);
    // An earlier version is read, not built from.
    const select = r.mount.querySelector<HTMLSelectElement>('#plan-bp-revision')!;
    select.value = '1';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();
    expect(r.$$('[data-block="build"]')).toHaveLength(1);
    expect(r.$$('.plan-build__holds')).toEqual([]);
    // An archived plan is built from no more.
    const archived = rig();
    archived.part.update(archived.view({ blueprint: revision(2, drafting), questions: waiting, plan: { ...plan, status: 'archived' } }));
    expect(archived.$$('[data-block="build"]')).toHaveLength(1);
    expect(archived.$$('.plan-build__holds')).toEqual([]);
  });

  it('draws the build plan again when what holds it changes: a question asked, or an answer changed since', () => {
    const r = rig();
    r.part.update(r.view());
    expect(r.$$('.plan-build__holds')).toEqual([]);
    r.part.update(r.view({ questions: [whereItLives('answered', true), signIn('answered')] }));
    expect(r.$$('.plan-build__hold').map((hold) => [hold.dataset['reason'], hold.textContent])).toEqual([
      ['newer', 'Your answer to “Where does the list live?” is newer than this version. “It goes on the shared list” was drawn without it, so it holds Shared list until Margo redraws it.'],
    ]);
    r.part.update(r.view({ questions: [whereItLives('answered'), signIn('answered'), card('colour', 'What colour is it?', 'open')] }));
    expect(r.$$('.plan-build__hold').map((hold) => hold.textContent)).toEqual([
      '“What colour is it?” waits for your answer. No step of How it works says what it decides, so it holds every heist.',
    ]);
    expect(r.$$('.plan-build__waits')).toHaveLength(5);
  });
});

describe('the build plan: holds in words', () => {
  const titles = new Map([['a', 'Accounts'], ['b', 'Lists']]);
  const hold = (more: Partial<BuildHold>): BuildHold => ({ key: 'k', reason: 'waiting', steps: [], wholePlan: false, heists: ['a'], ...more });

  it('names the steps a question holds and the heists it holds, and says when nothing names what it decides', () => {
    expect(holdWords(hold({ steps: [{ id: 's', title: 'You sign in' }, { id: 't', title: 'You share' }], heists: ['a', 'b'] }), 'How do you sign in?', titles)).toEqual({
      lead: '“How do you sign in?” waits for your answer.',
      why: 'Margo isn\'t sure yet how “You sign in” and “You share” work, so it holds Accounts and Lists.',
    });
    // A newer answer reads the same whoever wrote it down and however it
    // came: never "you answered" or "you changed", which can be wrong.
    expect(holdWords(hold({ reason: 'newer', wholePlan: true, heists: ['a', 'b'] }), 'Q?', titles)).toEqual({
      lead: 'Your answer to “Q?” is newer than this version.',
      why: 'No step of How it works says what it changes, so it holds every heist until Margo writes the Blueprint again.',
    });
    expect(holdWords(hold({ reason: 'newer', steps: [{ id: 's', title: 'One' }, { id: 't', title: 'Two' }] }), 'Q?', titles).why)
      .toBe('“One” and “Two” were drawn without it, so it holds Accounts until Margo redraws them.');
    expect(holdWords(hold({ reason: 'newer', steps: [{ id: 's', title: 'One' }] }), 'Q?', titles)).toEqual({
      lead: 'Your answer to “Q?” is newer than this version.',
      why: '“One” was drawn without it, so it holds Accounts until Margo redraws it.',
    });
  });

  it('sets each heist\'s name in bold inside the order, and lets no line of a goal become a heading', () => {
    const doc = parseBlueprintDocument({
      sections: { what: 'A list.', who: 'Two people.', done: 'No doubles.', scope: 'The list.' },
      requirements: [{ id: 'R1', text: 'One list.' }],
      build: { heists: [
        { key: 'search', title: 'Search and filter', goal: 'Find things.\n## Decisions', verify: 'Found.', covers: ['R1'] },
        { key: 'tags', title: 'Tags', goal: 'Tag things.', verify: 'Tagged.', covers: ['R1'], after: ['search'], because: 'it finds tags' },
      ] },
    }, { previous: null, cards: [] });
    const root = drawBuildPlan(doc, [], { holds: false });
    const lines = [...root.querySelectorAll<HTMLElement>('.plan-build__line')];
    expect(lines.map((line) => [line.textContent, [...line.querySelectorAll('.plan-build__name')].map((name) => name.textContent)])).toEqual([
      ['First: Search and filter.', ['Search and filter']],
      ['Then: Tags, once Search and filter is merged, because it finds tags.', ['Tags', 'Search and filter']],
    ]);
    const goal = root.querySelector('.plan-build__heist[data-key="search"] .plan-build__goal')!;
    expect(goal.querySelectorAll('h1, h2, h3, h4, h5, h6')).toHaveLength(0);
    expect(goal.textContent).toContain('## Decisions');
  });

  it('shows what the Blueprint\'s Markdown escapes as it was written, with no backslash, and lets no escaped mark open or close', () => {
    const shown = (markdown: string): HTMLElement => renderMarkdown(markdown, document.createElement('div'));
    // A goal line that would underline a heading, escaped.
    const fine = shown(markdownWithoutHeadings('Fine\n==='));
    expect([fine.textContent?.includes('==='), fine.textContent?.includes('\\'), fine.querySelectorAll('h1, h2').length]).toEqual([true, false, 0]);
    for (const hard of ['C++ *beta*', 'Code `x`', '<b>x</b> & y']) {
      const bold = shown(`**${markdownLiteral(hard)}** waits`);
      expect([bold.querySelector('strong')?.textContent, bold.textContent, bold.querySelectorAll('code, em, b').length]).toEqual([hard, `${hard} waits`, 0]);
    }
  });

  it('refuses by name to draw a build plan the document does not have', () => {
    expect(() => drawBuildPlan(exampleDocument(PLAN_EXAMPLES[0]!), [], { holds: true })).toThrow(BuildPlanError);
  });
});
