// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BlueprintDocument, FlowStep } from '../../../src/plans/blueprint-doc.js';
import type { PlanBlueprintJson, PlanRecordJson, PlanViewQuestionJson } from '../lib/plan-client.js';
import { exampleDocument, PLAN_EXAMPLES } from '../../mock/plan-examples.js';
import type { BlueprintActions, BlueprintPartHandle, BlueprintView } from './plan-blueprint.js';
import { FlowPartError, changesBehind, flowPart } from './plan-flow.js';

/**
 * "How it works", the flow diagram (#693 phase 2): its steps are buttons in
 * reading order, a step's panel says what decided it and leads to the deck
 * or to Margo, Play walks the usual way and waits at a decision, and the
 * part keeps the owner's place across reads of the plan.
 */

const plan: PlanRecordJson = { id: 'plan-0123456789ab', name: 'Pantry Pal', repo: null, status: 'planning', blueprintRevision: 2, createdAt: 't', updatedAt: 't' };
const base = exampleDocument(PLAN_EXAMPLES[0]!);

/** Pantry Pal as Margo redraws it once "Where does the list live?" is
 * answered: the step is decided by the card. "It tries again" rests on a
 * card of its own, to try a change behind the scenes. */
function redrawn(): BlueprintDocument {
  const steps = base.flow!.steps.map((step): FlowStep => {
    if (step.id === 'save') return { ...step, unsure: null, decidedBy: ['data-storage'] };
    if (step.id === 'retry') return { ...step, decidedBy: ['retry-often', 'retry-card'] };
    return step;
  });
  return { ...base, flow: { ...base.flow!, steps } };
}

function card(key: string, over: Partial<PlanViewQuestionJson> = {}): PlanViewQuestionJson {
  return {
    planId: plan.id, key, seq: 1, status: 'open', cardRevision: 1,
    card: {
      kind: 'options', question: `Question about ${key}?`, context: 'c', tag: null,
      options: [{ id: 'a', label: `Pick A for ${key}`, detail: '' }, { id: 'b', label: `Pick B for ${key}`, detail: '' }],
      recommendedOption: 'a', recommendation: 'Because.', keep: null,
    },
    answer: null, note: null, answeredBy: null, askedAt: 't', answeredAt: null, parkedAt: null, changedSinceBlueprint: false,
    ...over,
  } as PlanViewQuestionJson;
}

const answered = (key: string, over: Partial<PlanViewQuestionJson> = {}): PlanViewQuestionJson =>
  card(key, { status: 'answered', answer: { kind: 'option', optionId: 'b' }, answeredBy: 'owner', answeredAt: 't', ...over });

let actions: BlueprintActions;
let host: HTMLElement;
let part: BlueprintPartHandle;

function view(doc: BlueprintDocument, questions: readonly PlanViewQuestionJson[], over: Partial<BlueprintView> = {}): BlueprintView {
  const blueprint: PlanBlueprintJson = { planId: plan.id, revision: 2, createdAt: 't', format: 2, document: doc };
  return { plan, blueprint, questions, marks: [], actions, ...over };
}

const $ = <T extends Element = HTMLElement>(selector: string): T => {
  const found = host.querySelector<T>(selector);
  if (found === null) throw new Error(`no ${selector}`);
  return found;
};
const step = (id: string): HTMLButtonElement => $<HTMLButtonElement>(`.plan-flow__step[data-step="${id}"]`);
const node = (id: string): SVGGElement => $<SVGGElement>(`.plan-flow__node[data-step="${id}"]`);
const panelText = (): string => $('.plan-flow__panel').textContent ?? '';
const buttonIn = (scope: string, words: string): HTMLButtonElement => {
  const found = [...host.querySelectorAll<HTMLButtonElement>(`${scope} button`)].find((button) => button.textContent?.trim() === words);
  if (found === undefined) throw new Error(`no "${words}" button in ${scope}`);
  return found;
};

beforeEach(() => {
  // Reduced motion: every redraw and every move of Play lands at once.
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('reduce'), media: query, addEventListener: () => undefined, removeEventListener: () => undefined }));
  actions = { keep: vi.fn(), star: vi.fn(), say: vi.fn(async () => undefined), revisions: vi.fn(), revision: vi.fn(), openDeckAt: vi.fn() };
  host = document.createElement('section');
  document.body.append(host);
  part = flowPart(host);
});

afterEach(() => {
  part.dispose();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe('the steps', () => {
  it('are buttons in reading order, named with their lane, and the diagram has a text alternative', () => {
    part.update(view(base, [card('data-storage'), card('sign-in')]));
    const buttons = [...host.querySelectorAll<HTMLButtonElement>('.plan-flow__steps button')];
    expect(buttons.map((button) => button.dataset['step'])).toEqual(['start', 'add', 'save', 'buzz', 'see', 'tick', 'signal', 'hold', 'update', 'home', 'end']);
    expect(buttons.every((button) => button.type === 'button')).toBe(true);
    expect(step('add').getAttribute('aria-label')).toBe("2. You: You add oat milk, scan it or type it. Margo isn't sure yet.");
    expect(step('signal').getAttribute('aria-label')).toBe('7. Your partner: Signal in the shop?. It goes Yes or No signal.');
    // The drawing itself is hidden from screen readers; the words stand for it.
    expect($('.plan-flow__svg').getAttribute('aria-hidden')).toBe('true');
    const alt = $('.plan-flow__alt');
    expect($('.plan-flow__steps').getAttribute('aria-describedby')).toBe(alt.id);
    expect(alt.textContent).toContain('How Pantry Pal works, drawn as a road with a lane for each: You, Pantry Pal and Your partner.');
    expect(alt.textContent).toContain('2 steps wait on your answer.');
    // It renders no list or heading of the Markdown kind.
    expect(host.querySelectorAll('li, .md-h1')).toHaveLength(0);
  });

  it('a step whose card waits is dashed, and drawn solid with the answer once its card is answered', () => {
    part.update(view(base, [card('data-storage'), card('sign-in')]));
    expect(node('add').classList.contains('is-dashed')).toBe(true);
    expect(node('add').textContent).toContain("MARGO ISN'T SURE YET");
    part.update(view(base, [card('data-storage'), answered('sign-in')]));
    expect(node('add').classList.contains('is-dashed')).toBe(false);
    expect(node('add').classList.contains('is-chosen')).toBe(true);
    expect(node('add').textContent).not.toContain("MARGO ISN'T SURE YET");
    expect(step('add').getAttribute('aria-label')).toBe('2. You: You add oat milk, You chose: Pick B for sign-in.');
    expect($('.plan-flow__head-note').textContent).toContain('1 open question');
  });
});

describe("a step's panel", () => {
  it('a dashed step: "Margo isn\'t sure", her pick, and Answer it opens the deck at its card', () => {
    part.update(view(base, [card('data-storage'), card('sign-in')]));
    expect($('.plan-flow__panel').hidden).toBe(true);
    step('add').click();
    expect($('.plan-flow__panel').hidden).toBe(false);
    expect(step('add').getAttribute('aria-expanded')).toBe('true');
    expect(panelText()).toContain("Margo isn't sure. This step waits on your answer to:Question about sign-in?");
    expect(panelText()).toContain("Margo's pick: Pick A for sign-in");
    buttonIn('.plan-flow__panel', 'Answer it').click();
    expect(actions.openDeckAt).toHaveBeenCalledWith('sign-in');
    expect(actions.say).not.toHaveBeenCalled();
  });

  it('a step decided by a card: "Your answer to …", and Change my answer opens the deck there without a turn', () => {
    part.update(view(redrawn(), [answered('data-storage'), card('sign-in')]));
    step('save').click();
    expect(panelText()).toContain('Decided by');
    expect(panelText()).toContain('✓ You chose: Pick B for data-storage');
    expect(panelText()).toContain('Your answer to “Question about data-storage?”');
    expect(panelText()).not.toContain('You changed this since');
    buttonIn('.plan-flow__panel', 'Change my answer').click();
    expect(actions.openDeckAt).toHaveBeenCalledWith('data-storage');
    expect(actions.say).not.toHaveBeenCalled();
  });

  it('a step Margo assumed says so and where the assumption is', () => {
    part.update(view(base, [card('data-storage'), card('sign-in')]));
    step('buzz').click();
    expect(panelText()).toContain("Margo's call: Your partner's phone buzzes quietly when you add something.");
    expect(panelText()).toContain('It is under Assumed in the Blueprint below, where you can keep it or change it.');
    expect(host.querySelectorAll('.plan-flow__panel .plan-flow__reason button')).toHaveLength(0);
  });

  it('"You changed this since": Margo redraws it when you next write; on an archived plan only that it changed', () => {
    part.update(view(redrawn(), [answered('data-storage', { changedSinceBlueprint: true }), card('sign-in')]));
    expect(node('save').classList.contains('is-changed')).toBe(true);
    expect(step('save').getAttribute('aria-label')).toContain('You changed this since.');
    step('save').click();
    expect(panelText()).toContain('You changed this since; Margo redraws it when you next write.');
    part.update(view(redrawn(), [answered('data-storage', { changedSinceBlueprint: true }), card('sign-in')], { plan: { ...plan, status: 'archived' } }));
    expect(panelText()).toContain('You changed this since.');
    expect(panelText()).not.toContain('redraws');
    // Archived: nothing to change and no one to write to.
    expect(host.querySelector('.plan-flow__talk')).toBeNull();
    expect([...host.querySelectorAll('.plan-flow__panel button')].map((button) => button.textContent)).not.toContain('Change my answer');
  });

  it('Change this step and Ask Margo about this step write to her about the step', async () => {
    part.update(view(base, [card('data-storage'), card('sign-in')]));
    step('see').click();
    const box = $<HTMLTextAreaElement>('.plan-flow__talk-box');
    buttonIn('.plan-flow__talk', 'Change this step').click();
    expect(actions.say).not.toHaveBeenCalled();
    expect($('.plan-flow__talk-status').textContent).toBe('Say what should happen here first.');
    box.value = 'Make it instant.';
    box.dispatchEvent(new Event('input'));
    buttonIn('.plan-flow__talk', 'Change this step').click();
    await vi.waitFor(() => expect(box.value).toBe(''));
    box.value = 'Why a minute?';
    box.dispatchEvent(new Event('input'));
    buttonIn('.plan-flow__talk', 'Ask Margo about this step').click();
    await vi.waitFor(() => expect(actions.say).toHaveBeenCalledTimes(2));
    expect(vi.mocked(actions.say).mock.calls).toEqual([
      ['Make it instant.', { kind: 'step', key: 'see', intent: 'change', revision: 2 }],
      ['Why a minute?', { kind: 'step', key: 'see', intent: 'ask', revision: 2 }],
    ]);
  });

  it('Escape closes it and gives the focus back to the step; Step after goes on in reading order', () => {
    part.update(view(base, [card('data-storage'), card('sign-in')]));
    step('see').focus();
    step('see').dispatchEvent(new MouseEvent('click', { detail: 0, bubbles: true }));
    // From the keyboard, the focus goes into the panel.
    expect(document.activeElement?.className).toBe('plan-flow__p-title');
    expect(document.activeElement?.textContent).toBe('Your partner sees it');
    buttonIn('.plan-flow__p-nav', 'Step after →').click();
    expect(document.activeElement?.textContent).toBe('They tick it off');
    $('.plan-flow__panel').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect($('.plan-flow__panel').hidden).toBe(true);
    expect(document.activeElement).toBe(step('tick'));
  });
});

describe('behind the scenes', () => {
  it('is off by default; a changed answer only hidden steps rest on marks the switch until it is on', () => {
    const questions = [answered('data-storage'), card('sign-in'), answered('retry-card', { changedSinceBlueprint: true })];
    expect(changesBehind(redrawn(), questions)).toBe(1);
    part.update(view(redrawn(), questions));
    const toggle = $<HTMLInputElement>('.plan-flow__switch-input');
    expect(toggle.checked).toBe(false);
    expect(host.querySelector('.plan-flow__step[data-step="retry"]')).toBeNull();
    expect($('.plan-flow__behind-note').hidden).toBe(false);
    expect($('.plan-flow__behind-note').textContent).toBe('1 change behind the scenes');
    toggle.checked = true;
    toggle.dispatchEvent(new Event('change'));
    expect($('.plan-flow__behind-note').hidden).toBe(true);
    expect(step('retry').getAttribute('aria-label')).toContain('Behind the scenes: It tries again');
    expect(node('retry').classList.contains('is-changed')).toBe(true);
    // A change a shown step rests on too is not "behind the scenes".
    expect(changesBehind(redrawn(), [answered('data-storage', { changedSinceBlueprint: true })])).toBe(0);
  });
});

describe('Play', () => {
  it('walks the usual way with Next step, waits at the decision, and goes the way picked', () => {
    part.update(view(base, [card('data-storage'), card('sign-in')]));
    const next = buttonIn('.plan-flow__bar', 'Next step');
    next.click();
    expect(node('start').classList.contains('is-lit')).toBe(true);
    for (let press = 0; press < 6; press += 1) next.click();
    expect(node('signal').classList.contains('is-lit')).toBe(true);
    expect($('.plan-flow__caption').textContent).toBe('7Signal in the shop? Pick a way to go on:');
    expect($('.plan-flow__branch').hidden).toBe(false);
    expect([...host.querySelectorAll('.plan-flow__branch button')].map((button) => button.textContent)).toEqual(['Yes', 'No signal']);
    // Pressing on while it waits moves nothing.
    next.click();
    expect(node('signal').classList.contains('is-lit')).toBe(true);
    buttonIn('.plan-flow__branch', 'No signal').click();
    expect($('.plan-flow__branch').hidden).toBe(true);
    next.click();
    expect(node('hold').classList.contains('is-lit')).toBe(true);
    expect(host.querySelector('.plan-flow__road--prog.is-walked[data-edge="signal>hold"]')).not.toBeNull();
    expect(host.querySelector('.plan-flow__road--prog.is-walked[data-edge="signal>update"]')).toBeNull();
    expect(buttonIn('.plan-flow__bar', 'Play on').getAttribute('aria-pressed')).toBe('false');
  });
});

describe('across reads of the plan', () => {
  it('keeps its elements: the open panel, typed words, the Play position and the switch', () => {
    part.update(view(base, [card('data-storage'), card('sign-in')]));
    const svg = $('.plan-flow__svg');
    const toggle = $<HTMLInputElement>('.plan-flow__switch-input');
    toggle.checked = true;
    toggle.dispatchEvent(new Event('change'));
    buttonIn('.plan-flow__bar', 'Next step').click();
    buttonIn('.plan-flow__bar', 'Next step').click();
    step('see').click();
    const box = $<HTMLTextAreaElement>('.plan-flow__talk-box');
    box.value = 'Half typed';
    box.dispatchEvent(new Event('input'));
    box.focus();
    // A new read: the sign-in card is answered meanwhile.
    part.update(view(base, [card('data-storage'), answered('sign-in')]));
    expect($('.plan-flow__svg')).toBe(svg);
    expect($<HTMLTextAreaElement>('.plan-flow__talk-box')).toBe(box);
    expect(box.value).toBe('Half typed');
    expect(document.activeElement).toBe(box);
    expect($('.plan-flow__panel').hidden).toBe(false);
    expect($<HTMLInputElement>('.plan-flow__switch-input').checked).toBe(true);
    expect(node('add').classList.contains('is-lit')).toBe(true);
    // A new revision with a step gone: Play goes on where it was.
    const fewer = { ...base, flow: { ...base.flow!, steps: base.flow!.steps.filter((one) => one.id !== 'home').map((one) => (one.next === 'home' ? { ...one, next: 'end' } : one)) } };
    part.update(view(fewer, [card('data-storage'), answered('sign-in')]));
    expect(host.querySelector('.plan-flow__step[data-step="home"]')).toBeNull();
    expect(node('add').classList.contains('is-lit')).toBe(true);
    expect(box.value).toBe('Half typed');
  });

  it('refuses a revision with no flow to draw', () => {
    expect(() => part.update(view({ ...base, flow: null }, []))).toThrow(new FlowPartError('the flow part was given revision 2, which has no flow to draw'));
  });
});
