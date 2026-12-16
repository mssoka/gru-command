// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseBlueprintDocument, type BlueprintDocument } from '../../../src/plans/blueprint-doc.js';
import type { PlanBlueprintJson, PlanRecordJson, PlanViewQuestionJson } from '../lib/plan-client.js';
import { exampleDocument, PLAN_EXAMPLES } from '../../mock/plan-examples.js';
import type { BlueprintActions, BlueprintPartHandle } from './plan-blueprint.js';
import { flowPart } from './plan-flow.js';
import { FLOW_SHAPES, PROBE_FLOWS, crossingFlows, documentWith, drawnProblems, generateFlow, loopOutOfDashed, probeDocument, type FlowShape } from './plan-flow-oracle.test-support.js';

/**
 * "How it works" as drawn (#693, review round 1): for any flow GC accepts,
 * no road runs through a step it does not join, and each shows between its
 * two; no two roads lie on top of each other; steps stand apart, each in
 * its lane, their words inside them; every branch's words show clear of
 * steps, lane names and other words; and nothing is off the drawing. The
 * oracle reads the SVG the part draws and measures it on its own, never
 * through the layout's boxes.
 *
 * Review round 2: two roads never read as one (side by side, or one
 * running straight on into the other where they cross); no road over its
 * own step's words; lane names drawn over the roads, in full. The seeds are
 * chosen, not the first N: every shape, and the seeds that turned each
 * known router fault red in a sweep of seeds 1 to 1200 (most of them by two
 * seeds), so the file stays well inside its limit on CI.
 */

/** Generated flows this test draws: 1 and 4 bring every shape; 20 drew two
 * roads as one with behind the scenes on; 28 and 619 draw a crossing that
 * reads straight on without that rule; 1295 brings eight ways into one end
 * in one lane (behind the scenes off), two of them over its caption until
 * the router widened on both sides of the end; the rest each catch a router
 * fault the others miss. */
const CHOSEN_SEEDS: readonly number[] = [1, 4, 5, 20, 28, 39, 54, 59, 93, 95, 103, 107, 113, 139, 242, 619, 897, 1295];

/** Each test draws up to about 330 diagrams in a second or two; its limit leaves room on a slow runner. */
const DRAWN_LIMIT_MS = 15_000;

/** Roads that pass under a lane name (the name drawn over them, on its
 * backing) in each set drawn here, behind the scenes off and on: the router
 * keeps roads off the names where it can, so these stay where they are. */
const UNDER_NAMES: Readonly<Record<'demos' | 'probes' | 'crossing' | 'seeds', number>> = { demos: 0, probes: 0, crossing: 0, seeds: 22 };


const plan: PlanRecordJson = { id: 'plan-0123456789ab', name: 'Drawn', repo: null, status: 'planning', blueprintRevision: 2, createdAt: 't', updatedAt: 't' };

let host: HTMLElement;
let part: BlueprintPartHandle;
const tally = { underNames: 0 };
const underNames = (): number => tally.underNames;
const actions: BlueprintActions = {
  keep: async () => undefined, star: async () => undefined, say: async () => undefined,
  revisions: async () => [], revision: async () => { throw new Error('not in this test'); }, openDeckAt: () => undefined,
} as unknown as BlueprintActions;

function open(key: string): PlanViewQuestionJson {
  return {
    planId: plan.id, key, seq: 1, status: 'open', cardRevision: 1,
    card: { kind: 'options', question: `${key}?`, context: 'c', tag: null, options: [{ id: 'a', label: 'A', consequence: '' }], recommendedOption: 'a', recommendation: 'r', keep: null },
    answer: null, note: null, answeredBy: null, askedAt: 't', answeredAt: null, parkedAt: null, changedSinceBlueprint: false,
  } as PlanViewQuestionJson;
}

/** Draw `doc` with behind the scenes off, then on; the problems found each time. */
function problems(doc: BlueprintDocument, cards: readonly string[] = []): string[] {
  const blueprint: PlanBlueprintJson = { planId: plan.id, revision: 2, createdAt: 't', format: 2, document: doc };
  part.update({ plan, blueprint, questions: cards.map(open), marks: [], notes: [], actions });
  const found = drawnProblems(host, tally).map((problem) => `behind off: ${problem}`);
  const toggle = host.querySelector<HTMLInputElement>('.plan-flow__switch-input')!;
  if (!toggle.closest('label')!.hidden) {
    toggle.checked = true;
    toggle.dispatchEvent(new Event('change'));
    found.push(...drawnProblems(host, tally).map((problem) => `behind on: ${problem}`));
    toggle.checked = false;
    toggle.dispatchEvent(new Event('change'));
  }
  return found;
}

beforeEach(() => {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('reduce'), media: query, addEventListener: () => undefined, removeEventListener: () => undefined }));
  tally.underNames = 0;
  host = document.createElement('section');
  document.body.append(host);
  part = flowPart(host);
});

afterEach(() => {
  part.dispose();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe('any flow GC accepts draws cleanly', { timeout: DRAWN_LIMIT_MS }, () => {
  it('the demo plans', () => {
    for (const example of PLAN_EXAMPLES) {
      const doc = exampleDocument(example);
      expect(problems(doc, example.cards.map((card) => card.key)), example.key).toEqual([]);
    }
    expect(underNames()).toBe(UNDER_NAMES.demos);
  });

  it('the review\'s probe flows', () => {
    for (const name of Object.keys(PROBE_FLOWS)) expect(problems(probeDocument(name)), name).toEqual([]);
    expect(underNames()).toBe(UNDER_NAMES.probes);
  });

  it('a loop out of a dashed step keeps off its dashed tag (the correctness review\'s flow 1080)', () => {
    const flow = loopOutOfDashed();
    expect(problems(flow.document, flow.cards)).toEqual([]);
  });

  it('the longest words GC lets through (60 characters), on every kind of step, dashed and behind the scenes too', () => {
    // 60 characters, the most a title or a sub may have.
    const long = 'Everybody in the household hears about it, wherever they are';
    const flow = {
      lanes: [{ id: 'you', name: 'You and everyone you share it with' }, { id: 'app', name: 'The shared pantry app', app: true }],
      steps: [
        { id: 'start', lane: 'you', kind: 'start', title: long, next: 'dashed' },
        { id: 'dashed', lane: 'you', kind: 'step', title: long, sub: long, icon: 'list', unsure: 'q1', next: 'quiet' },
        { id: 'quiet', kind: 'step', title: long, sub: long, icon: 'server', behind: true, next: 'solid' },
        { id: 'solid', lane: 'app', kind: 'step', title: long, sub: long, icon: 'bell', next: 'ask' },
        { id: 'ask', lane: 'you', kind: 'decision', title: long, icon: 'signal', branches: [{ label: 'Yes, and straight away too', to: 'end', side: false }, { label: 'Not yet: ask me again tomorrow', to: 'dashed', side: true }] },
        { id: 'end', lane: 'you', kind: 'end', title: long },
      ],
    };
    const doc = parseBlueprintDocument(documentWith(flow), { previous: null, cards: [{ key: 'q1', status: 'open' }] });
    expect(problems(doc, ['q1'])).toEqual([]);
  });

  it('the crossing shape: two ways from a decision that meet again at one end, every lane and side (162 flows)', () => {
    const found: string[] = [];
    for (const flow of crossingFlows()) for (const problem of problems(flow.document)) found.push(`${flow.name}: ${problem}`);
    expect(found).toEqual([]);
    expect(underNames()).toBe(UNDER_NAMES.crossing);
  });

  it('Physio\'s app lane reads "REMINDERS" in full, behind the scenes off and on', () => {
    const physio = PLAN_EXAMPLES.find((example) => example.key === 'physio')!;
    const doc = exampleDocument(physio);
    expect(problems(doc, physio.cards.map((card) => card.key)).filter((problem) => problem.includes('lane name'))).toEqual([]);
    const names = [...host.querySelectorAll('.plan-flow__lane-name')].map((name) => name.textContent);
    expect(names).toContain('REMINDERS');
  });

  it('chosen generated flows, behind the scenes off and on: every shape, and the seeds that caught known faults', () => {
    const seen = new Set<FlowShape>();
    const found: string[] = [];
    for (const seed of CHOSEN_SEEDS) {
      const flow = generateFlow(seed);
      for (const shape of flow.shapes) seen.add(shape);
      for (const problem of problems(flow.document, flow.cards.map((card) => card.key))) found.push(`seed ${seed}: ${problem}`);
    }
    expect(found.slice(0, 40)).toEqual([]);
    expect([...FLOW_SHAPES].filter((shape) => !seen.has(shape))).toEqual([]);
    expect(underNames()).toBe(UNDER_NAMES.seeds);
  });
});
