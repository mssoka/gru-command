// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseBlueprintDocument, type BlueprintDocument } from '../../../src/plans/blueprint-doc.js';
import type { PlanBlueprintJson, PlanRecordJson, PlanViewQuestionJson } from '../lib/plan-client.js';
import { exampleDocument, PLAN_EXAMPLES } from '../../mock/plan-examples.js';
import type { BlueprintActions, BlueprintPartHandle } from './plan-blueprint.js';
import { flowPart } from './plan-flow.js';
import { FLOW_SHAPES, PROBE_FLOWS, documentWith, drawnProblems, generateFlow, probeDocument, type FlowShape } from './plan-flow-oracle.test-support.js';

/**
 * "How it works" as drawn (#693, review round 1): for any flow GC accepts,
 * no road runs through a step it does not join, and each shows between its
 * two; no two roads lie on top of each other; steps stand apart, each in
 * its lane, their words inside them; every branch's words show clear of
 * steps, lane names and other words; and nothing is off the drawing. The
 * oracle reads the SVG the part draws and measures it on its own, never
 * through the layout's boxes.
 */

const plan: PlanRecordJson = { id: 'plan-0123456789ab', name: 'Drawn', repo: null, status: 'planning', blueprintRevision: 2, createdAt: 't', updatedAt: 't' };

let host: HTMLElement;
let part: BlueprintPartHandle;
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
  part.update({ plan, blueprint, questions: cards.map(open), marks: [], actions });
  const found = drawnProblems(host).map((problem) => `behind off: ${problem}`);
  const toggle = host.querySelector<HTMLInputElement>('.plan-flow__switch-input')!;
  if (!toggle.closest('label')!.hidden) {
    toggle.checked = true;
    toggle.dispatchEvent(new Event('change'));
    found.push(...drawnProblems(host).map((problem) => `behind on: ${problem}`));
    toggle.checked = false;
    toggle.dispatchEvent(new Event('change'));
  }
  return found;
}

beforeEach(() => {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('reduce'), media: query, addEventListener: () => undefined, removeEventListener: () => undefined }));
  host = document.createElement('section');
  document.body.append(host);
  part = flowPart(host);
});

afterEach(() => {
  part.dispose();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe('any flow GC accepts draws cleanly', () => {
  it('the demo plans', () => {
    for (const example of PLAN_EXAMPLES) {
      const doc = exampleDocument(example);
      expect(problems(doc, example.cards.map((card) => card.key)), example.key).toEqual([]);
    }
  });

  it('the review\'s probe flows', () => {
    for (const name of Object.keys(PROBE_FLOWS)) expect(problems(probeDocument(name)), name).toEqual([]);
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

  it('200 generated flows, behind the scenes off and on, every shape among them', () => {
    const seen = new Set<FlowShape>();
    const found: string[] = [];
    for (let seed = 1; seed <= 200; seed += 1) {
      const flow = generateFlow(seed);
      for (const shape of flow.shapes) seen.add(shape);
      for (const problem of problems(flow.document, flow.cards.map((card) => card.key))) found.push(`seed ${seed}: ${problem}`);
    }
    expect(found.slice(0, 40)).toEqual([]);
    expect([...FLOW_SHAPES].filter((shape) => !seen.has(shape))).toEqual([]);
  });
});
