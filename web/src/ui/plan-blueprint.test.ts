// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PlanBlueprintJson, PlanQuestionJson, PlanRecordJson } from '../lib/plan-client.js';
import { exampleDocument, PLAN_EXAMPLES } from '../../mock/plan-examples.js';
import { BLUEPRINT_EMPTY_TEXT, mountPlanBlueprint, type BlueprintActions, type BlueprintView } from './plan-blueprint.js';

/**
 * The Blueprint's host on the Plan room page (#693 phase 2): one mount for
 * "How it works", one for the sections. Until a part draws them, the
 * sections are the revision as Markdown and the flow mount stays empty.
 */

afterEach(() => {
  document.body.replaceChildren();
});

const plan: PlanRecordJson = { id: 'plan-0123456789ab', name: 'Pantry Pal', repo: null, status: 'planning', blueprintRevision: 2, createdAt: 't', updatedAt: 't' };
const pantry = PLAN_EXAMPLES[0]!;
const document2: PlanBlueprintJson = { planId: plan.id, revision: 2, createdAt: 't', format: 2, document: exampleDocument(pantry) };
const markdown1: PlanBlueprintJson = { planId: plan.id, revision: 1, createdAt: 't', format: 1, body: '# Pantry Pal\n\n- **R1** Old words.' };
const noFlow: PlanBlueprintJson = { ...document2, document: { ...exampleDocument(pantry), flow: null } };
const questions: PlanQuestionJson[] = pantry.cards.map((card, index) => ({
  planId: plan.id, key: card.key, seq: index + 1, status: 'open', cardRevision: 1,
  card: { kind: 'open', question: `Question ${card.key}?`, context: 'c', tag: null, options: [], recommendedOption: null, recommendation: null, keep: null },
  answer: null, note: null, answeredBy: null, askedAt: 't', answeredAt: null, parkedAt: null,
}));
const actions: BlueprintActions = { keep: vi.fn(), star: vi.fn(), say: vi.fn() };

function host(parts?: Parameters<typeof mountPlanBlueprint>[1]) {
  const root = document.createElement('div');
  root.append(Object.assign(document.createElement('p'), { textContent: 'what was there' }));
  document.body.append(root);
  return { root, host: mountPlanBlueprint(root, parts) };
}

describe('the Blueprint host', () => {
  it('replaces the pane with its two mounts, the flow first and hidden, and shows the empty Blueprint', () => {
    const { root, host: h } = host();
    expect([...root.children].map((child) => `${child.tagName.toLowerCase()}#${child.id}`)).toEqual(['section#plan-flow', 'div#plan-sections']);
    expect([h.flowMount.hidden, h.flowMount.getAttribute('aria-label')]).toEqual([true, 'How it works']);
    expect(h.sectionsMount.textContent).toBe(BLUEPRINT_EMPTY_TEXT);
  });

  it('writes a document as Markdown without its flow, with the plan name, the decisions and the owner\'s marks; a phase-1 revision as it was written', () => {
    const { host: h } = host();
    h.render({ plan, blueprint: document2, questions, marks: [{ kind: 'starred', key: 'recipes', text: 'Suggest a recipe from what is in the pantry.', markedAt: 't' }], actions });
    const headings = [...h.sectionsMount.querySelectorAll('.md-h1, .md-h2')].map((node) => node.textContent);
    expect(headings).toEqual(['Pantry Pal', 'What this is', 'Who it is for', 'What done looks like', 'In and out', 'Requirements', 'How it is built', 'Assumed', 'Parked']);
    expect(h.sectionsMount.querySelector('li')?.textContent).toBe('R1 Both people see the same list on their own phone.');
    expect(h.sectionsMount.textContent).toContain('Suggest a recipe from what is in the pantry. ★ (starred: it stays)');
    expect([h.flowMount.hidden, h.flowMount.childElementCount]).toEqual([true, 0]);
    h.render({ plan, blueprint: markdown1, questions, marks: [], actions });
    expect(h.sectionsMount.querySelector('li')?.textContent).toBe('R1 Old words.');
    h.render({ plan, blueprint: null, questions, marks: [], actions });
    expect(h.sectionsMount.textContent).toBe(BLUEPRINT_EMPTY_TEXT);
  });

  it('hands each part its own emptied mount and the view, and draws the flow only for a document that has one', () => {
    const flow = vi.fn((mount: HTMLElement, _view: BlueprintView) => { mount.append(document.createElement('svg')); });
    const sections = vi.fn((mount: HTMLElement) => { mount.append(document.createElement('article')); });
    const { host: h } = host({ flow, sections });
    h.render({ plan, blueprint: document2, questions, marks: [], actions });
    h.render({ plan, blueprint: document2, questions, marks: [], actions });
    expect([h.flowMount.hidden, h.flowMount.childElementCount, h.sectionsMount.childElementCount]).toEqual([false, 1, 1]);
    expect(flow.mock.calls[0]![1]).toEqual({ plan, blueprint: document2, questions, marks: [], actions });
    for (const blueprint of [markdown1, noFlow]) {
      h.render({ plan, blueprint, questions, marks: [], actions });
      expect([h.flowMount.hidden, h.flowMount.childElementCount, h.sectionsMount.childElementCount]).toEqual([true, 0, 1]);
    }
    expect([flow.mock.calls.length, sections.mock.calls.length]).toEqual([2, 4]);
    h.showEmpty();
    expect([h.flowMount.hidden, h.flowMount.childElementCount, h.sectionsMount.textContent]).toEqual([true, 0, BLUEPRINT_EMPTY_TEXT]);
  });
});
