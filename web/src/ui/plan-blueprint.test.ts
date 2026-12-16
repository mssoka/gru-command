// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { blueprintShownText } from '../../../src/plans/blueprint-doc.js';
import { renderMarkdown } from '../lib/markdown.js';
import type { PlanBlueprintJson, PlanRecordJson, PlanViewQuestionJson } from '../lib/plan-client.js';
import { exampleDocument, PLAN_EXAMPLES } from '../../mock/plan-examples.js';
import {
  BLUEPRINT_EMPTY_TEXT,
  mountPlanBlueprint,
  type BlueprintActions,
  type BlueprintPart,
  type BlueprintView,
} from './plan-blueprint.js';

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
const questions: PlanViewQuestionJson[] = pantry.cards.map((card, index) => ({
  planId: plan.id, key: card.key, seq: index + 1, status: 'open', cardRevision: 1,
  card: { kind: 'open', question: `Question ${card.key}?`, context: 'c', tag: null, options: [], recommendedOption: null, recommendation: null, keep: null },
  answer: null, note: null, answeredBy: null, askedAt: 't', answeredAt: null, parkedAt: null, changedSinceBlueprint: false,
}));
const actions: BlueprintActions = { keep: vi.fn(), star: vi.fn(), say: vi.fn(), revisions: vi.fn(), revision: vi.fn(), openDeckAt: vi.fn() };

/** A part that records what the host asked of it. */
function recordingPart(name: string, log: string[]): BlueprintPart {
  return (mount) => {
    log.push(`${name} made`);
    const drawn = document.createElement('article');
    mount.append(drawn);
    return {
      update: (view: BlueprintView) => {
        log.push(`${name} update ${view.plan.id} r${view.blueprint.revision}`);
      },
      dispose: () => {
        log.push(`${name} dispose`);
      },
    };
  };
}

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

  it('makes each part once per plan and keeps its elements, updates it on every read, and lets it go for another plan, a revision without a flow, and the empty Blueprint', () => {
    const log: string[] = [];
    const { host: h } = host({ flow: recordingPart('flow', log), sections: recordingPart('sections', log) });
    h.render({ plan, blueprint: document2, questions, marks: [], actions });
    const drawn = h.sectionsMount.firstElementChild;
    h.render({ plan, blueprint: document2, questions, marks: [], actions });
    expect(h.sectionsMount.firstElementChild).toBe(drawn);
    expect([h.flowMount.hidden, h.flowMount.childElementCount, h.sectionsMount.childElementCount]).toEqual([false, 1, 1]);
    expect(log.splice(0)).toEqual([
      'flow made', 'flow update plan-0123456789ab r2', 'sections made', 'sections update plan-0123456789ab r2',
      'flow update plan-0123456789ab r2', 'sections update plan-0123456789ab r2',
    ]);
    // A revision with no flow, then phase 1's Markdown: the flow part goes, the sections stay.
    h.render({ plan, blueprint: noFlow, questions, marks: [], actions });
    h.render({ plan, blueprint: markdown1, questions, marks: [], actions });
    expect([h.flowMount.hidden, h.flowMount.childElementCount, h.sectionsMount.firstElementChild]).toEqual([true, 0, drawn]);
    expect(log.splice(0)).toEqual(['flow dispose', 'sections update plan-0123456789ab r2', 'sections update plan-0123456789ab r1']);
    // Another plan: both are let go and made again for it.
    const other = { ...plan, id: 'plan-ba9876543210' };
    h.render({ plan: other, blueprint: { ...document2, planId: other.id }, questions, marks: [], actions });
    expect(h.sectionsMount.firstElementChild).not.toBe(drawn);
    expect(log.splice(0)).toEqual([
      'sections dispose', 'flow made', 'flow update plan-ba9876543210 r2', 'sections made', 'sections update plan-ba9876543210 r2',
    ]);
    h.showEmpty();
    expect([h.flowMount.hidden, h.flowMount.childElementCount, h.sectionsMount.textContent]).toEqual([true, 0, BLUEPRINT_EMPTY_TEXT]);
    expect(log.splice(0)).toEqual(['flow dispose', 'sections dispose']);
  });

  it('checks a quote against the text the page shows: the shown text is what the Markdown renderer puts on the page, line breaks aside', () => {
    const samples = [
      'Plain words, **bold words**, _leaning words_, ~~struck~~ and *one* more.',
      'A [link](https://example.com) and an ![image](https://example.com/a.png) and a [bad one](javascript:alert) kept as written.',
      'Escaped \\*stars\\* and `code with **marks**` and `` a `tick` ``.',
      '# Heading ##\n\nA paragraph\non two lines.\n\n---\n\n> A quote with **weight**\n> on two lines.',
      '- one\n- two with `code`\n  still two\n  - nested **three**\n\n1. first\n2) second',
      '| Who | What |\n|:---|---:|\n| **Café** | bread \\| rolls |\n| baker |',
      '```ts\nconst a = 1;\n```\n\n~~~\nplain fence\n~~~',
      '**In:** the shared list, scanning, ticking off in the shop.\n\n**Out:** prices and recipes.',
      'snake_case_words stay, and _this_ leans; a lone * star and a lone _ stay.',
      'A paragraph\non two lines with __strong__ words, and in__side__ one.',
      '| Who | What |\n|---|---|\n| baker | bread | extra |\n| alone |',
    ];
    for (const sample of samples) {
      const page = renderMarkdown(sample, document.createElement('div')).textContent;
      expect(blueprintShownText(sample).replaceAll('\n', ''), sample).toBe(page);
    }
    expect(blueprintShownText('**In:** the shared list.\n\n- one\n- two')).toBe('In: the shared list.\none\ntwo');
  });

  it('keeps the lines the page shows in the shown text, since a quote is found within one line: a paragraph\'s lines, a list item\'s, each cell of a table row', () => {
    const lines = (markdown: string): string[] => blueprintShownText(markdown).split('\n');
    expect(lines('A paragraph\non two lines with __strong__ words, and in__side__ one.')).toEqual(['A paragraph', 'on two lines with strong words, and inside one.']);
    expect(lines('- one\n  still one\n- two')).toEqual(['one', 'still one', 'two']);
    // A row has the header's cells: one past them is dropped, a missing one is empty.
    expect(lines('| Who | What |\n|---|---|\n| baker | bread | extra |\n| alone |')).toEqual(['Who', 'What', 'baker', 'bread', 'alone', '']);
    expect(lines('> quoted\n> twice\n\n# Head\nText')).toEqual(['quoted', 'twice', 'Head', 'Text']);
  });
});
