// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { blueprintShownText } from '../../../src/plans/blueprint-doc.js';
import { renderMarkdown } from '../lib/markdown.js';
import type { PlanBlueprintJson, PlanRecordJson, PlanViewQuestionJson } from '../lib/plan-client.js';
import { exampleDocument, PANTRY_AGREED, PLAN_EXAMPLES } from '../../mock/plan-examples.js';
import {
  BLUEPRINT_EMPTY_TEXT,
  BLUEPRINT_READING_EVENT,
  mountPlanBlueprint,
  type BlueprintActions,
  type BlueprintLeftovers,
  type BlueprintPart,
  type BlueprintReading,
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
const actions: BlueprintActions = { keep: vi.fn(), star: vi.fn(), say: vi.fn(), addNote: vi.fn(), changeNote: vi.fn(), withdrawNote: vi.fn(), sendNotes: vi.fn(), reopenNote: vi.fn(), revisions: vi.fn(), revision: vi.fn(), openDeckAt: vi.fn() };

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
  it('replaces the pane with its mounts, the build plan first, then the flow, both hidden, and shows the empty Blueprint', () => {
    const { root, host: h } = host();
    expect([...root.children].map((child) => `${child.tagName.toLowerCase()}#${child.id}`)).toEqual(['section#plan-build', 'section#plan-flow', 'div#plan-flow-left', 'div#plan-sections']);
    expect([h.buildMount.hidden, h.buildMount.getAttribute('aria-label')]).toEqual([true, 'Build plan']);
    expect([h.flowMount.hidden, h.flowMount.getAttribute('aria-label')]).toEqual([true, 'How it works']);
    expect(h.sectionsMount.textContent).toBe(BLUEPRINT_EMPTY_TEXT);
  });

  it('writes a document as Markdown without its flow, with the plan name, the decisions and the owner\'s marks; a phase-1 revision as it was written', () => {
    const { host: h } = host();
    h.render({ plan, blueprint: document2, questions, marks: [{ kind: 'starred', key: 'recipes', text: 'Suggest a recipe from what is in the pantry.', markedAt: 't' }], notes: [], actions });
    const headings = [...h.sectionsMount.querySelectorAll('.md-h1, .md-h2')].map((node) => node.textContent);
    expect(headings).toEqual(['Pantry Pal', 'What this is', 'Who it is for', 'What done looks like', 'In and out', 'Requirements', 'How it is built', 'Assumed', 'Parked']);
    expect(h.sectionsMount.querySelector('li')?.textContent).toBe('R1 Both people see the same list on their own phone.');
    expect(h.sectionsMount.textContent).toContain('Suggest a recipe from what is in the pantry. ★ (starred: it stays)');
    expect([h.flowMount.hidden, h.flowMount.childElementCount]).toEqual([true, 0]);
    h.render({ plan, blueprint: markdown1, questions, marks: [], notes: [], actions });
    expect(h.sectionsMount.querySelector('li')?.textContent).toBe('R1 Old words.');
    h.render({ plan, blueprint: null, questions, marks: [], notes: [], actions });
    expect(h.sectionsMount.textContent).toBe(BLUEPRINT_EMPTY_TEXT);
  });

  it('makes each part once per plan and keeps its elements, updates it on every read, and lets it go for another plan, a revision without a flow, and the empty Blueprint', () => {
    const log: string[] = [];
    const { host: h } = host({ flow: recordingPart('flow', log), sections: recordingPart('sections', log) });
    h.render({ plan, blueprint: document2, questions, marks: [], notes: [], actions });
    const drawn = h.sectionsMount.firstElementChild;
    h.render({ plan, blueprint: document2, questions, marks: [], notes: [], actions });
    expect(h.sectionsMount.firstElementChild).toBe(drawn);
    expect([h.flowMount.hidden, h.flowMount.childElementCount, h.sectionsMount.childElementCount]).toEqual([false, 1, 1]);
    expect(log.splice(0)).toEqual([
      'sections made', 'flow made', 'flow update plan-0123456789ab r2', 'sections update plan-0123456789ab r2',
      'flow update plan-0123456789ab r2', 'sections update plan-0123456789ab r2',
    ]);
    // A revision with no flow, then phase 1's Markdown: the flow part goes, the sections stay.
    h.render({ plan, blueprint: noFlow, questions, marks: [], notes: [], actions });
    h.render({ plan, blueprint: markdown1, questions, marks: [], notes: [], actions });
    expect([h.flowMount.hidden, h.flowMount.childElementCount, h.sectionsMount.firstElementChild]).toEqual([true, 0, drawn]);
    expect(log.splice(0)).toEqual(['flow dispose', 'sections update plan-0123456789ab r2', 'sections update plan-0123456789ab r1']);
    // Another plan: both are let go and made again for it.
    const other = { ...plan, id: 'plan-ba9876543210' };
    h.render({ plan: other, blueprint: { ...document2, planId: other.id }, questions, marks: [], notes: [], actions });
    expect(h.sectionsMount.firstElementChild).not.toBe(drawn);
    expect(log.splice(0)).toEqual([
      'sections dispose', 'sections made', 'flow made', 'flow update plan-ba9876543210 r2', 'sections update plan-ba9876543210 r2',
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

describe('one page: How it works shows what the sections show', () => {
  const earlier1: PlanBlueprintJson = { ...document2, revision: 1, document: exampleDocument(PLAN_EXAMPLES[1]!) };
  const latest3: PlanBlueprintJson = { ...document2, revision: 3 };

  /** A flow part that records each view it is given, and a sections part
   * that says what it shows when told to, as the Blueprint page does. */
  function onePage() {
    const flowViews: BlueprintView[] = [];
    const log: string[] = [];
    let left: BlueprintLeftovers = { notes: [], hadFocus: false };
    const flow: BlueprintPart = () => ({
      update: (view) => { flowViews.push(view); },
      show: () => { log.push('flow show'); },
      letGo: () => left,
      dispose: () => { log.push('flow dispose'); },
    });
    let sectionsMount: HTMLElement | null = null;
    const opened: string[] = [];
    const sections: BlueprintPart = (mount) => {
      sectionsMount = mount;
      return {
        update: () => undefined,
        dispose: () => { log.push('sections dispose'); },
        showLatest: () => {
          log.push('sections latest');
          say({ kind: 'latest' });
        },
        showAssumption: (key) => {
          opened.push(key);
          return key === 'sync-speed';
        },
      };
    };
    const say = (reading: BlueprintReading): void => {
      sectionsMount!.dispatchEvent(new CustomEvent<BlueprintReading>(BLUEPRINT_READING_EVENT, { bubbles: true, detail: reading }));
    };
    const made = host({ flow, sections });
    made.host.render({ plan, blueprint: latest3, questions, marks: [], notes: [], actions });
    const leave = (given: BlueprintLeftovers): void => { left = given; };
    return { ...made, flowViews, log, say, opened, leave };
  }

  it('draws an earlier version\'s own flow, read only, while the sections show it, and the latest again after', () => {
    const { host: h, flowViews, log, say } = onePage();
    expect(flowViews.splice(0).map((view) => [view.blueprint.revision, view.latest])).toEqual([[3, undefined]]);
    // Being read: the diagram keeps its place unseen, so nothing jumps (it
    // never shows the latest over version 1's words), and is kept.
    say({ kind: 'earlier', revision: 1, blueprint: null });
    expect([h.flowMount.hidden, h.flowMount.classList.contains('is-waiting'), flowViews.length, log]).toEqual([false, true, 0, []]);
    say({ kind: 'earlier', revision: 1, blueprint: earlier1 });
    expect([h.flowMount.hidden, h.flowMount.classList.contains('is-waiting')]).toEqual([false, false]);
    expect(flowViews.splice(0).map((view) => [view.blueprint.revision, view.latest, view.blueprint.format === 2 && view.blueprint.document.flow?.lanes[0]?.name])).toEqual([[1, 3, earlier1.format === 2 && earlier1.document.flow?.lanes[0]?.name]]);
    // A read meanwhile (her version 4) keeps version 1 drawn, and names the latest.
    h.render({ plan, blueprint: { ...latest3, revision: 4 }, questions, marks: [], notes: [], actions });
    expect(flowViews.splice(0).map((view) => [view.blueprint.revision, view.latest])).toEqual([[1, 4]]);
    say({ kind: 'latest' });
    expect([h.flowMount.hidden, ...flowViews.splice(0).map((view) => [view.blueprint.revision, view.latest])]).toEqual([false, [4, undefined]]);
    // An earlier version with no flow (phase 1's Markdown): set aside, not let go.
    say({ kind: 'earlier', revision: 1, blueprint: markdown1 });
    expect([h.flowMount.hidden, flowViews.length, log]).toEqual([true, 0, []]);
  });

  it('sets the diagram aside while What changed? is up, keeping it, and brings it back after', () => {
    const { host: h, flowViews, log, say } = onePage();
    flowViews.splice(0);
    say({ kind: 'compare' });
    h.render({ plan, blueprint: { ...latest3, revision: 4 }, questions, marks: [], notes: [], actions });
    expect([h.flowMount.hidden, flowViews.length, log]).toEqual([true, 0, []]);
    say({ kind: 'latest' });
    expect([h.flowMount.hidden, flowViews.map((view) => view.blueprint.revision)]).toEqual([false, [4]]);
  });

  it('opens the deck\'s "See how … works" at the latest version: an earlier one or What changed? goes back first', () => {
    const { host: h, flowViews, log, say } = onePage();
    say({ kind: 'compare' });
    flowViews.splice(0);
    expect(h.showFlow()).toBe(true);
    expect([log, h.flowMount.hidden, flowViews.map((view) => [view.blueprint.revision, view.latest])]).toEqual([['sections latest', 'flow show'], false, [[3, undefined]]]);
  });

  it('draws the new plan\'s latest when the plan is switched while an earlier version is shown, never the old plan\'s version', () => {
    const { host: h, flowViews, say } = onePage();
    say({ kind: 'earlier', revision: 1, blueprint: earlier1 });
    flowViews.splice(0);
    const other: PlanRecordJson = { ...plan, id: 'plan-ba9876543210', name: 'Bakery' };
    h.render({ plan: other, blueprint: { ...latest3, planId: other.id }, questions, marks: [], notes: [], actions });
    expect(flowViews.map((view) => [view.plan.id, view.blueprint.revision, view.latest])).toEqual([[other.id, 3, undefined]]);
  });

  it('a latest version with no flow takes the diagram away and keeps on show what was typed in it and not sent, with the focus if it was there', () => {
    const { host: h, root, leave } = onePage();
    leave({ notes: [{ lead: 'What you typed about “Their phone buzzes”:', words: 'Make it louder' }], hadFocus: true });
    h.render({ plan, blueprint: { ...noFlow, revision: 4 }, questions, marks: [], notes: [], actions });
    const left = root.querySelector<HTMLElement>('#plan-flow-left')!;
    expect([h.flowMount.hidden, left.hidden, left.textContent]).toEqual([true, false, 'Version 4 has no drawing of How it works. What you had there and did not send:What you typed about “Their phone buzzes”:Make it louderPut away']);
    expect(document.activeElement).toBe(left.querySelector('.plan-flow__note'));
    // Put away: gone, and the focus on the sections.
    left.querySelector<HTMLButtonElement>('button')!.click();
    expect([left.hidden, left.childElementCount, document.activeElement]).toEqual([true, 0, h.sectionsMount]);
    // Nothing typed, the focus in the large view: a line says why it went, with the focus.
    const held = onePage();
    held.leave({ notes: [], hadFocus: true });
    held.host.render({ plan, blueprint: { ...noFlow, revision: 4 }, questions, marks: [], notes: [], actions });
    const heldLeft = held.root.querySelector<HTMLElement>('#plan-flow-left')!;
    expect([heldLeft.textContent, document.activeElement]).toEqual(['Version 4 has no drawing of How it works.Put away', heldLeft.querySelector('.plan-flow__note')]);
    // Another plan: it was this plan's, so it goes.
    held.host.render({ plan: { ...plan, id: 'plan-ba9876543210' }, blueprint: { ...latest3, planId: 'plan-ba9876543210' }, questions, marks: [], notes: [], actions });
    expect([heldLeft.hidden, heldLeft.childElementCount]).toEqual([true, 0]);
    // Nothing typed, the focus elsewhere: it just goes.
    const quiet = onePage();
    quiet.host.render({ plan, blueprint: { ...noFlow, revision: 4 }, questions, marks: [], notes: [], actions });
    expect([quiet.host.flowMount.hidden, quiet.root.querySelector<HTMLElement>('#plan-flow-left')!.hidden]).toEqual([true, true]);
  });

  it('gives the diagram the way to an assumption under What Margo assumed, when the sections can open one', () => {
    const { flowViews, opened } = onePage();
    const view = flowViews.at(-1)!;
    expect([view.showAssumption?.('sync-speed'), view.showAssumption?.('gone')]).toEqual([true, false]);
    expect(opened).toEqual(['sync-speed', 'gone']);
    // The Markdown sections open none: the diagram is given no way there.
    const log: string[] = [];
    const views: BlueprintView[] = [];
    const { host: plain } = host({ flow: () => ({ update: (one) => { views.push(one); }, dispose: () => log.push('dispose') }) });
    plain.render({ plan, blueprint: latest3, questions, marks: [], notes: [], actions });
    expect(views.map((one) => one.showAssumption)).toEqual([undefined]);
  });
});

describe('one page: the build plan shows what the sections show', () => {
  const agreed: PlanBlueprintJson = { planId: plan.id, revision: 3, createdAt: 't', format: 2, document: exampleDocument(PANTRY_AGREED) };
  const earlier: PlanBlueprintJson = { ...agreed, revision: 2 };

  function page() {
    const views: BlueprintView[] = [];
    const sectionViews: BlueprintView[] = [];
    const log: string[] = [];
    let sectionsMount: HTMLElement | null = null;
    const build: BlueprintPart = () => ({ update: (view) => { views.push(view); }, dispose: () => { log.push('build dispose'); } });
    const flow: BlueprintPart = () => ({ update: () => undefined, dispose: () => undefined, showStep: (id) => { log.push(`step ${id}`); return true; } });
    const sections: BlueprintPart = (mount) => {
      sectionsMount = mount;
      return { update: (view) => { sectionViews.push(view); }, dispose: () => undefined, showNote: (id) => { log.push(`note ${id}`); return id === 'N1'; } };
    };
    const made = host({ build, flow, sections });
    const say = (reading: BlueprintReading): void => {
      sectionsMount!.dispatchEvent(new CustomEvent<BlueprintReading>(BLUEPRINT_READING_EVENT, { bubbles: true, detail: reading }));
    };
    return { ...made, views, sectionViews, log, say };
  }

  it('draws the build plan above How it works, tells the sections to leave its block out, and leads its steps into the diagram', () => {
    const { host: h, views, sectionViews, log } = page();
    h.render({ plan, blueprint: agreed, questions, marks: [], notes: [], actions, turn: 'idle' });
    expect([h.buildMount.hidden, views.map((view) => [view.blueprint.revision, view.latest, view.turn])]).toEqual([false, [[3, undefined, 'idle']]]);
    expect(sectionViews.map((view) => view.buildDrawn)).toEqual([true]);
    expect(views[0]!.showStep?.('add')).toBe(true);
    // A note Approve waits for: the build plan leads to it in the sections.
    expect([views[0]!.showNote?.('N1'), views[0]!.showNote?.('N9')]).toEqual([true, false]);
    expect(log).toEqual(['step add', 'note N1', 'note N9']);
    // Her turn starts: only the build plan hears it.
    h.setTurn('thinking');
    expect([views.at(-1)!.turn, sectionViews.length]).toEqual(['thinking', 1]);
    h.setTurn('thinking');
    expect(views).toHaveLength(2);
  });

  it('follows the version read: earlier, read only; kept unseen while it is read; away during What changed?; gone with a latest version that has none', () => {
    const { host: h, views, log, say } = page();
    h.render({ plan, blueprint: agreed, questions, marks: [], notes: [], actions });
    views.splice(0);
    say({ kind: 'earlier', revision: 2, blueprint: null });
    expect([h.buildMount.hidden, h.buildMount.classList.contains('is-waiting'), views.length]).toEqual([false, true, 0]);
    say({ kind: 'earlier', revision: 2, blueprint: earlier });
    expect(views.splice(0).map((view) => [view.blueprint.revision, view.latest])).toEqual([[2, 3]]);
    say({ kind: 'earlier', revision: 1, blueprint: markdown1 });
    expect([h.buildMount.hidden, views.length, log]).toEqual([true, 0, []]);
    say({ kind: 'compare' });
    expect([h.buildMount.hidden, views.length]).toEqual([true, 0]);
    say({ kind: 'latest' });
    expect([h.buildMount.hidden, views.splice(0).map((view) => view.blueprint.revision)]).toEqual([false, [3]]);
    h.render({ plan, blueprint: { ...document2, revision: 4 }, questions, marks: [], notes: [], actions });
    expect([h.buildMount.hidden, log]).toEqual([true, ['build dispose']]);
  });
});
