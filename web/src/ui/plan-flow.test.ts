// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BlueprintDocument, FlowStep } from '../../../src/plans/blueprint-doc.js';
import type { PlanBlueprintJson, PlanRecordJson, PlanViewQuestionJson } from '../lib/plan-client.js';
import { exampleDocument, PLAN_EXAMPLES } from '../../mock/plan-examples.js';
import type { BlueprintActions, BlueprintPartHandle, BlueprintView } from './plan-blueprint.js';
import { FLOW_DWELL_MS, FLOW_GLIDE_MS, FlowPartError, changesBehind, flowPart } from './plan-flow.js';

/**
 * "How it works", the flow diagram (#693 phase 2). In the Blueprint it is a
 * picture of the whole road with "See it large"; the large view is the same
 * diagram in a modal layer over the page, with Play, the switch and a
 * step's panel. Its steps are one Tab stop with the arrows between, a
 * step's panel says what decided it and leads to the deck or to Margo, Play
 * walks the usual way and waits at a decision, and the part keeps the
 * owner's place across reads of the plan, in either place.
 */

const plan: PlanRecordJson = { id: 'plan-0123456789ab', name: 'Pantry Pal', repo: null, status: 'planning', blueprintRevision: 2, createdAt: 't', updatedAt: 't' };
const base = exampleDocument(PLAN_EXAMPLES[0]!);

/** Pantry Pal as Margo redraws it once "Where does the list live?" is
 * answered: the step is decided by the card. "It tries again" rests on a
 * card of its own, to try a change behind the scenes. */
function redrawn(change: (step: FlowStep) => FlowStep = (one) => one): BlueprintDocument {
  const steps = base.flow!.steps.map((step): FlowStep => {
    if (step.id === 'save') return change({ ...step, unsure: null, decidedBy: ['data-storage'] });
    if (step.id === 'retry') return change({ ...step, decidedBy: ['retry-often', 'retry-card'] });
    return change(step);
  });
  return { ...base, flow: { ...base.flow!, steps } };
}

function card(key: string, over: Partial<PlanViewQuestionJson> = {}): PlanViewQuestionJson {
  return {
    planId: plan.id, key, seq: 1, status: 'open', cardRevision: 1,
    card: {
      kind: 'options', question: `Question about ${key}?`, context: 'c', tag: null,
      options: [{ id: 'a', label: `Pick A for ${key}`, consequence: '' }, { id: 'b', label: `Pick B for ${key}`, consequence: '' }],
      recommendedOption: 'a', recommendation: 'Because.', keep: null,
    },
    answer: null, note: null, answeredBy: null, askedAt: 't', answeredAt: null, parkedAt: null, changedSinceBlueprint: false,
    ...over,
  } as PlanViewQuestionJson;
}

const answered = (key: string, over: Partial<PlanViewQuestionJson> = {}): PlanViewQuestionJson =>
  card(key, { status: 'answered', answer: { kind: 'option', optionId: 'b' }, answeredBy: 'owner', answeredAt: 't', ...over });

const WAITING = (): readonly PlanViewQuestionJson[] => [card('data-storage'), card('sign-in')];

let actions: BlueprintActions;
let host: HTMLElement;
let outside: HTMLButtonElement;
let part: BlueprintPartHandle;

function view(doc: BlueprintDocument, questions: readonly PlanViewQuestionJson[], over: Partial<BlueprintView> = {}): BlueprintView {
  const blueprint: PlanBlueprintJson = { planId: plan.id, revision: 2, createdAt: 't', format: 2, document: doc };
  return { plan, blueprint, questions, marks: [], actions, ...over };
}

// The large view lives outside the mount: look in the whole page.
const $ = <T extends Element = HTMLElement>(selector: string): T => {
  const found = document.querySelector<T>(selector);
  if (found === null) throw new Error(`no ${selector}`);
  return found;
};
const step = (id: string): HTMLButtonElement => $<HTMLButtonElement>(`.plan-flow__step[data-step="${id}"]`);
const node = (id: string): SVGGElement => $<SVGGElement>(`.plan-flow__node[data-step="${id}"]`);
const pill = (edge: string): SVGGElement => $<SVGGElement>(`.plan-flow__pill[data-edge="${edge}"]`);
const panelText = (): string => $('.plan-flow__panel').textContent ?? '';
const buttonIn = (scope: string, words: string): HTMLButtonElement => {
  const found = [...document.querySelectorAll<HTMLButtonElement>(`${scope} button`)].find((button) => button.textContent?.trim() === words);
  if (found === undefined) throw new Error(`no "${words}" button in ${scope}`);
  return found;
};
const key = (target: Element, name: string, extra: KeyboardEventInit = {}): KeyboardEvent => {
  const event = new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...extra });
  target.dispatchEvent(event);
  return event;
};
const tap = (target: Element): void => {
  target.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
};
const type = (box: HTMLTextAreaElement, words: string): void => {
  box.value = words;
  box.dispatchEvent(new Event('input'));
};
const next = (): void => buttonIn('.plan-flow__bar', 'Next step').click();
const lit = (): string[] => [...document.querySelectorAll('.plan-flow__node.is-lit')].map((one) => one.getAttribute('data-step')!);
const largeOpen = (): boolean => document.querySelector('.plan-flow-layer') !== null;

/** Draw, then open the large view with its button. */
function openLarge(doc: BlueprintDocument = base, questions: readonly PlanViewQuestionJson[] = WAITING()): void {
  part.update(view(doc, questions));
  $<HTMLButtonElement>('.plan-flow__large').click();
}

/** A browser that moves things: motion on, and the frames run by hand. */
function motion(): { readonly run: (now: number) => void; readonly pending: () => number } {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: false, media: query, addEventListener: () => undefined, removeEventListener: () => undefined }));
  let frames: FrameRequestCallback[] = [];
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
  vi.spyOn(performance, 'now').mockReturnValue(1000);
  return {
    run: (now: number): void => {
      const due = frames;
      frames = [];
      for (const callback of due) callback(now);
    },
    pending: () => frames.length,
  };
}

/** translate(x y) of an SVG transform. */
function at(element: Element): readonly [number, number] {
  const match = /translate\(([-\d.]+) ([-\d.]+)\)/u.exec(element.getAttribute('transform') ?? '');
  if (match === null) throw new Error(`no translate on ${element.outerHTML.slice(0, 80)}`);
  return [Number(match[1]), Number(match[2])];
}

beforeEach(() => {
  // Reduced motion: every redraw and every move of Play lands at once.
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('reduce'), media: query, addEventListener: () => undefined, removeEventListener: () => undefined }));
  actions = { keep: vi.fn(), star: vi.fn(), say: vi.fn(async () => undefined), revisions: vi.fn(), revision: vi.fn(), openDeckAt: vi.fn() };
  outside = document.createElement('button');
  outside.textContent = 'Answer the deck';
  host = document.createElement('section');
  document.body.append(outside, host);
  part = flowPart(host);
});

afterEach(() => {
  part.dispose();
  document.body.replaceChildren();
  document.body.className = '';
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('in the Blueprint: the whole road as a picture', () => {
  it('shows the picture with See it large; the steps, Play and the panel wait in the large view', () => {
    part.update(view(base, WAITING()));
    expect($('.plan-flow__heading').textContent).toBe('How it works');
    const large = $<HTMLButtonElement>('.plan-flow__large');
    expect([large.hidden, large.textContent, large.getAttribute('aria-haspopup')]).toEqual([false, '⤢ See it large', 'dialog']);
    expect(large.querySelector('[aria-hidden="true"]')?.textContent).toBe('⤢');
    // No step is a separate target or Tab stop here: the button is the one way in.
    expect($('.plan-flow__steps').hidden).toBe(true);
    expect([$('.plan-flow__bar').hidden, $('.plan-flow__foot').hidden, $('.plan-flow__panel').hidden]).toEqual([true, true, true]);
    // The words stand for the picture.
    expect($('.plan-flow__alt').textContent).toContain('How Pantry Pal works, drawn as a road through three lanes, one for each person and one for the app: You, Pantry Pal and Your partner.');
    expect($('.plan-flow__alt').textContent).toContain('See it large to play it through and open each step.');
  });

  it('a tap anywhere on the picture opens the large view', () => {
    part.update(view(base, WAITING()));
    tap($('.plan-flow__view'));
    expect(largeOpen()).toBe(true);
  });
});

describe('the large view', () => {
  it('is a modal dialog over the page: the same diagram moved in, the page out of reach, the focus on Play', () => {
    part.update(view(base, WAITING()));
    const root = $('.plan-flow');
    const svg = $('.plan-flow__svg');
    $<HTMLButtonElement>('.plan-flow__large').click();
    const layer = $('.plan-flow-layer');
    expect([layer.getAttribute('role'), layer.getAttribute('aria-modal')]).toEqual(['dialog', 'true']);
    expect(document.getElementById(layer.getAttribute('aria-labelledby')!)?.textContent).toBe('How Pantry Pal works');
    expect(layer.contains(root)).toBe(true);
    expect($('.plan-flow__svg')).toBe(svg);
    // The Blueprint keeps its place; the rest of the page is inert.
    expect(host.querySelector('.plan-flow__away')).not.toBeNull();
    expect([outside.hasAttribute('inert'), host.hasAttribute('inert'), layer.hasAttribute('inert')]).toEqual([true, true, false]);
    expect(document.body.classList.contains('plan-flow-open')).toBe(true);
    expect(document.activeElement).toBe(buttonIn('.plan-flow__bar', 'Play'));
    expect([$('.plan-flow__steps').hidden, $('.plan-flow__bar').hidden, $<HTMLButtonElement>('.plan-flow__large').hidden]).toEqual([false, false, true]);
    expect($('.plan-flow__alt').textContent).toContain('Each step follows as a button that opens what decided it.');
  });

  it('Escape puts it away and gives the focus back to See it large; ✕ Close does the same', () => {
    openLarge();
    key(document.activeElement!, 'Escape');
    expect(largeOpen()).toBe(false);
    expect(host.contains($('.plan-flow'))).toBe(true);
    expect(host.querySelector('.plan-flow__away')).toBeNull();
    expect([outside.hasAttribute('inert'), host.hasAttribute('inert'), document.body.classList.contains('plan-flow-open')]).toEqual([false, false, false]);
    expect(document.activeElement).toBe($('.plan-flow__large'));
    $<HTMLButtonElement>('.plan-flow__large').click();
    const close = $<HTMLButtonElement>('.plan-flow__close-large');
    expect([close.textContent, close.getAttribute('aria-label')]).toEqual(['✕ Close', 'Close the large view']);
    close.click();
    expect(largeOpen()).toBe(false);
    expect(document.activeElement).toBe($('.plan-flow__large'));
  });

  it('holds the focus: Tab from the last stop goes round to the first, Shift+Tab back', () => {
    openLarge();
    const layer = $('.plan-flow-layer');
    const close = $<HTMLButtonElement>('.plan-flow__close-large');
    const stepStop = [...document.querySelectorAll<HTMLButtonElement>('.plan-flow__step')].find((button) => button.tabIndex === 0)!;
    stepStop.focus();
    expect(key(stepStop, 'Tab').defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(close);
    key(close, 'Tab', { shiftKey: true });
    expect(document.activeElement).toBe(stepStop);
    // In between, Tab is the browser's own.
    const play = buttonIn('.plan-flow__bar', 'Play');
    play.focus();
    expect(key(play, 'Tab').defaultPrevented).toBe(false);
    expect(layer.contains(document.activeElement)).toBe(true);
  });

  it('a step\'s panel takes Escape first; the next Escape puts the large view away', () => {
    openLarge();
    step('see').focus();
    step('see').dispatchEvent(new MouseEvent('click', { detail: 0, bubbles: true }));
    expect($('.plan-flow__panel').hidden).toBe(false);
    key(document.activeElement!, 'Escape');
    expect([$('.plan-flow__panel').hidden, largeOpen()]).toEqual([true, true]);
    expect(document.activeElement).toBe(step('see'));
    key(step('see'), 'Escape');
    expect(largeOpen()).toBe(false);
  });

  it('keeps everything through reads while it is open, and back in the Blueprint', () => {
    openLarge();
    const root = $('.plan-flow');
    const toggle = $<HTMLInputElement>('.plan-flow__switch-input');
    toggle.checked = true;
    toggle.dispatchEvent(new Event('change'));
    next();
    next();
    step('see').click();
    const box = $<HTMLTextAreaElement>('.plan-flow__talk-box');
    type(box, 'Half typed');
    part.update(view(base, [card('data-storage'), answered('sign-in')], { plan: { ...plan, name: 'Pantry Pal 2' } }));
    expect([largeOpen(), $('.plan-flow-layer').contains(root)]).toEqual([true, true]);
    expect($('.plan-flow__heading').textContent).toBe('How Pantry Pal 2 works');
    expect([$<HTMLTextAreaElement>('.plan-flow__talk-box'), box.value, $('.plan-flow__panel').hidden]).toEqual([box, 'Half typed', false]);
    expect([toggle.checked, lit()]).toEqual([true, ['add']]);
    // Put away and opened again: the same place.
    $<HTMLButtonElement>('.plan-flow__close-large').click();
    part.update(view(base, [card('data-storage'), answered('sign-in')]));
    $<HTMLButtonElement>('.plan-flow__large').click();
    expect([$<HTMLTextAreaElement>('.plan-flow__talk-box'), box.value, $('.plan-flow__panel').hidden, toggle.checked, lit()]).toEqual([box, 'Half typed', false, true, ['add']]);
  });

  it('Answer it and Change my answer put the large view away before the deck opens', () => {
    openLarge(redrawn(), [answered('data-storage'), card('sign-in')]);
    const openDeck = vi.mocked(actions.openDeckAt);
    openDeck.mockImplementation(() => expect(largeOpen()).toBe(false));
    step('save').click();
    buttonIn('.plan-flow__panel', 'Change my answer').click();
    expect(openDeck).toHaveBeenCalledWith('data-storage');
    $<HTMLButtonElement>('.plan-flow__large').click();
    step('add').click();
    buttonIn('.plan-flow__panel', 'Answer it').click();
    expect(openDeck).toHaveBeenLastCalledWith('sign-in');
    expect(largeOpen()).toBe(false);
  });

  it('opens for the deck (show) with the focus in it, and returns it to See it large', () => {
    part.update(view(base, WAITING()));
    outside.focus();
    part.show!();
    expect(largeOpen()).toBe(true);
    expect(document.activeElement).toBe(buttonIn('.plan-flow__bar', 'Play'));
    $<HTMLButtonElement>('.plan-flow__close-large').click();
    expect(document.activeElement).toBe($('.plan-flow__large'));
  });

  it('is let go of with the part: the layer goes and the page is in reach again', () => {
    openLarge();
    part.dispose();
    expect([largeOpen(), outside.hasAttribute('inert'), document.body.classList.contains('plan-flow-open')]).toEqual([false, false, false]);
  });
});

describe('the steps', () => {
  it('are buttons in reading order, whatever order Margo wrote them in', () => {
    const shuffled = { ...base, flow: { ...base.flow!, steps: [...base.flow!.steps].reverse() } };
    openLarge(shuffled);
    const buttons = [...document.querySelectorAll<HTMLButtonElement>('.plan-flow__steps button')];
    expect(buttons.map((button) => button.dataset['step'])).toEqual(['start', 'add', 'save', 'buzz', 'see', 'tick', 'signal', 'hold', 'update', 'home', 'end']);
    expect(buttons.every((button) => button.type === 'button')).toBe(true);
    // The drawing itself is hidden from screen readers; the words stand for it.
    expect($('.plan-flow__svg').getAttribute('aria-hidden')).toBe('true');
    const alt = $('.plan-flow__alt');
    expect($('.plan-flow__steps').getAttribute('aria-describedby')).toBe(alt.id);
    expect(alt.textContent).toContain('At “Signal in the shop?” it goes one of two ways: “Yes” goes to “The list updates”; “No signal” goes to “Their phone keeps the tick”.');
    expect(alt.textContent).toContain('2 steps wait on your answer.');
    expect(document.querySelectorAll('li, .md-h1')).toHaveLength(0);
  });

  it('are named with their lane, the start and the end, once punctuated, and the ways counted', () => {
    openLarge();
    expect(step('start').getAttribute('aria-label')).toBe('1. The start, You: Running low.');
    expect(step('add').getAttribute('aria-label')).toBe("2. You: You add oat milk. Margo isn't sure yet.");
    expect(step('see').getAttribute('aria-label')).toBe('5. Your partner: Your partner sees it, within a minute.');
    expect(step('signal').getAttribute('aria-label')).toBe('7. Your partner: Signal in the shop? It goes one of two ways: Yes, or No signal.');
    expect(step('end').getAttribute('aria-label')).toBe('11. The end, You: No doubles bought.');
  });

  it('say three ways when there are three, from the flow', () => {
    const three = { ...base, flow: { ...base.flow!, steps: base.flow!.steps.map((one) => (one.id === 'signal' ? { ...one, branches: [...one.branches, { label: 'Wi-Fi', to: 'home', side: true }] } : one)) } };
    openLarge(three);
    expect(step('signal').getAttribute('aria-label')).toBe('7. Your partner: Signal in the shop? It goes one of three ways: Yes, No signal, or Wi-Fi.');
    expect($('.plan-flow__alt').textContent).toContain('it goes one of three ways:');
  });

  it('say where Play is, what it walked and the way picked', () => {
    openLarge();
    for (let press = 0; press < 7; press += 1) next();
    expect(step('see').getAttribute('aria-label')).toBe('5. Your partner: Your partner sees it, within a minute. Play walked past it.');
    expect(step('signal').getAttribute('aria-label')).toBe('7. Your partner: Signal in the shop? Play waits here for your pick. It goes one of two ways: Yes, or No signal.');
    buttonIn('.plan-flow__branch', 'No signal').click();
    expect(step('signal').getAttribute('aria-label')).toBe('7. Your partner: Signal in the shop? Play is here. It goes one of two ways: Yes, or No signal. You picked: No signal.');
  });

  it('a step whose card waits is dashed, and drawn solid with the answer alone once its card is answered', () => {
    openLarge();
    expect(node('add').classList.contains('is-dashed')).toBe(true);
    expect(node('add').textContent).toContain("MARGO ISN'T SURE YET");
    part.update(view(base, [card('data-storage'), answered('sign-in')]));
    expect(node('add').classList.contains('is-dashed')).toBe(false);
    expect(node('add').classList.contains('is-chosen')).toBe(true);
    expect(node('add').textContent).not.toContain("MARGO ISN'T SURE YET");
    expect(node('add').textContent).not.toContain('You chose');
    expect(step('add').getAttribute('aria-label')).toBe('2. You: You add oat milk, Pick B for sign-in.');
    expect($('.plan-flow__head-note').textContent).toContain('1 open question');
  });

  it('are one Tab stop: the arrows move along them in reading order, Home and End to the ends, and the stop follows', () => {
    openLarge();
    const stops = (): string[] => [...document.querySelectorAll<HTMLButtonElement>('.plan-flow__step')].filter((button) => button.tabIndex === 0).map((button) => button.dataset['step']!);
    expect(stops()).toEqual(['start']);
    step('start').focus();
    key(step('start'), 'ArrowRight');
    expect(document.activeElement).toBe(step('add'));
    key(step('add'), 'ArrowDown');
    key(step('save'), 'ArrowLeft');
    expect(document.activeElement).toBe(step('add'));
    key(step('add'), 'End');
    expect(document.activeElement).toBe(step('end'));
    expect(stops()).toEqual(['end']);
    key(step('end'), 'Home');
    expect(document.activeElement).toBe(step('start'));
    key(step('start'), 'ArrowUp');
    expect(document.activeElement).toBe(step('start'));
    expect(stops()).toEqual(['start']);
  });
});

describe("a step's panel", () => {
  it('a dashed step: "Margo isn\'t sure", her pick, and Answer it opens the deck at its card', () => {
    openLarge();
    expect($('.plan-flow__panel').hidden).toBe(true);
    step('add').click();
    expect($('.plan-flow__panel').hidden).toBe(false);
    expect($('.plan-flow').classList.contains('is-open')).toBe(true);
    expect(step('add').getAttribute('aria-expanded')).toBe('true');
    expect(panelText()).toContain("Margo isn't sure. This step waits on your answer to:Question about sign-in?");
    expect(panelText()).toContain("Margo's pick: Pick A for sign-in");
    buttonIn('.plan-flow__panel', 'Answer it').click();
    expect(actions.openDeckAt).toHaveBeenCalledWith('sign-in');
    expect(actions.say).not.toHaveBeenCalled();
  });

  it('a step decided by a card: "Your answer to …", and Change my answer opens the deck there without a turn', () => {
    openLarge(redrawn(), [answered('data-storage'), card('sign-in')]);
    step('save').click();
    expect(panelText()).toContain('Decided by');
    expect(panelText()).toContain('✓ You chose: Pick B for data-storage');
    expect(panelText()).toContain('Your answer to “Question about data-storage?”');
    expect(panelText()).not.toContain('You changed your answer since');
    buttonIn('.plan-flow__panel', 'Change my answer').click();
    expect(actions.openDeckAt).toHaveBeenCalledWith('data-storage');
    expect(actions.say).not.toHaveBeenCalled();
  });

  it('a step Margo assumed says so and where the assumption is', () => {
    openLarge();
    step('buzz').click();
    expect(panelText()).toContain("Margo's call: Your partner's phone buzzes quietly when you add something.");
    expect(panelText()).toContain('It is under Assumed in the Blueprint below, where you can keep it or change it.');
    expect(document.querySelectorAll('.plan-flow__panel .plan-flow__reason button')).toHaveLength(0);
  });

  it('"You changed your answer since Margo drew this": she redraws it when you next write to her; archived, only that it changed', () => {
    openLarge(redrawn(), [answered('data-storage', { changedSinceBlueprint: true }), card('sign-in')]);
    expect(node('save').classList.contains('is-changed')).toBe(true);
    expect(step('save').getAttribute('aria-label')).toContain('You changed your answer since Margo drew this.');
    step('save').click();
    expect(panelText()).toContain('You changed your answer since Margo drew this; she redraws it when you next write to her.');
    expect($('.plan-flow__key').textContent).toContain('you changed your answer since Margo drew it');
    part.update(view(redrawn(), [answered('data-storage', { changedSinceBlueprint: true }), card('sign-in')], { plan: { ...plan, status: 'archived' } }));
    expect(panelText()).toContain('You changed your answer since Margo drew this.');
    expect(panelText()).not.toContain('redraws');
    // Archived: nothing to change and no one to write to.
    expect(document.querySelector('.plan-flow__talk')).toBeNull();
    expect([...document.querySelectorAll('.plan-flow__panel button')].map((button) => button.textContent)).not.toContain('Change my answer');
  });

  it('Change this step and Ask Margo about this step write to her about the step, the buttons resting while it goes', async () => {
    openLarge();
    step('see').click();
    const box = $<HTMLTextAreaElement>('.plan-flow__talk-box');
    buttonIn('.plan-flow__talk', 'Change this step').click();
    expect(actions.say).not.toHaveBeenCalled();
    expect($('.plan-flow__talk-status').textContent).toBe('Say what should happen here first.');
    let release!: () => void;
    vi.mocked(actions.say).mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    type(box, 'Make it instant.');
    buttonIn('.plan-flow__talk', 'Change this step').click();
    expect([...document.querySelectorAll<HTMLButtonElement>('.plan-flow__talk button')].map((button) => button.disabled)).toEqual([true, true]);
    expect($('.plan-flow__talk-status').textContent).toBe('Sending…');
    release();
    await vi.waitFor(() => expect(box.value).toBe(''));
    expect([...document.querySelectorAll<HTMLButtonElement>('.plan-flow__talk button')].map((button) => button.disabled)).toEqual([false, false]);
    type(box, 'Why a minute?');
    buttonIn('.plan-flow__talk', 'Ask Margo about this step').click();
    await vi.waitFor(() => expect(actions.say).toHaveBeenCalledTimes(2));
    expect(vi.mocked(actions.say).mock.calls).toEqual([
      ['Make it instant.', { kind: 'step', key: 'see', intent: 'change', revision: 2 }],
      ['Why a minute?', { kind: 'step', key: 'see', intent: 'ask', revision: 2 }],
    ]);
  });

  it('words typed while a message goes are kept, in the box and for the next time the step opens', async () => {
    openLarge();
    step('see').click();
    const box = $<HTMLTextAreaElement>('.plan-flow__talk-box');
    let release!: () => void;
    vi.mocked(actions.say).mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    type(box, 'Make it instant.');
    buttonIn('.plan-flow__talk', 'Change this step').click();
    type(box, 'Make it instant. And quiet.');
    release();
    await vi.waitFor(() => expect($('.plan-flow__talk-status').textContent).toContain('Sent.'));
    expect(box.value).toBe('Make it instant. And quiet.');
    $<HTMLButtonElement>('.plan-flow__close').click();
    step('see').click();
    expect($<HTMLTextAreaElement>('.plan-flow__talk-box').value).toBe('Make it instant. And quiet.');
  });

  it('typed words come back when the step is opened again', () => {
    openLarge();
    step('see').click();
    type($<HTMLTextAreaElement>('.plan-flow__talk-box'), 'Not a minute');
    $<HTMLButtonElement>('.plan-flow__close').click();
    step('tick').click();
    expect($<HTMLTextAreaElement>('.plan-flow__talk-box').value).toBe('');
    step('see').click();
    expect($<HTMLTextAreaElement>('.plan-flow__talk-box').value).toBe('Not a minute');
    expect(document.querySelectorAll('.plan-flow__talk')).toHaveLength(1);
  });

  it('a write that fails says so: in its panel, or under the heading with the words when the panel was closed meanwhile', async () => {
    openLarge();
    step('see').click();
    const box = $<HTMLTextAreaElement>('.plan-flow__talk-box');
    vi.mocked(actions.say).mockRejectedValueOnce(new Error('GC is not reachable.'));
    type(box, 'Make it instant.');
    buttonIn('.plan-flow__talk', 'Change this step').click();
    await vi.waitFor(() => expect($('.plan-flow__talk-status').textContent).toBe('Not sent: GC is not reachable.'));
    expect(box.value).toBe('Make it instant.');
    expect($('.plan-flow__notes').hidden).toBe(true);
    let fail!: (error: Error) => void;
    vi.mocked(actions.say).mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { fail = reject; }));
    buttonIn('.plan-flow__talk', 'Change this step').click();
    $<HTMLButtonElement>('.plan-flow__close').click();
    fail(new Error('GC is not reachable.'));
    await vi.waitFor(() => expect($('.plan-flow__notes').hidden).toBe(false));
    expect($('.plan-flow__notes').textContent).toContain('Your words about “Your partner sees it” were not sent: GC is not reachable.');
    expect($('.plan-flow__note-words').textContent).toBe('Make it instant.');
  });

  it('Escape closes it, also when it was opened with the mouse; Step after goes on in reading order', () => {
    openLarge();
    step('see').focus();
    step('see').dispatchEvent(new MouseEvent('click', { detail: 0, bubbles: true }));
    // From the keyboard, the focus goes into the panel.
    expect(document.activeElement?.className).toBe('plan-flow__p-title');
    expect(document.activeElement?.textContent).toBe('Your partner sees it');
    buttonIn('.plan-flow__p-nav', 'Step after →').click();
    expect(document.activeElement?.textContent).toBe('They tick it off');
    key($('.plan-flow__panel'), 'Escape');
    expect($('.plan-flow__panel').hidden).toBe(true);
    expect(document.activeElement).toBe(step('tick'));
    // Opened with the mouse, the focus stays on the step: Escape there closes it too.
    step('buzz').focus();
    tap(step('buzz'));
    expect([$('.plan-flow__panel').hidden, document.activeElement]).toEqual([false, step('buzz')]);
    expect(key(step('buzz'), 'Escape').defaultPrevented).toBe(true);
    expect([$('.plan-flow__panel').hidden, largeOpen()]).toEqual([true, true]);
  });

  it('a read keeps the focus in the box when the open step\'s facts change', () => {
    openLarge(redrawn(), [answered('data-storage'), card('sign-in')]);
    step('save').click();
    const box = $<HTMLTextAreaElement>('.plan-flow__talk-box');
    type(box, 'Half typed');
    box.focus();
    part.update(view(redrawn(), [answered('data-storage', { changedSinceBlueprint: true }), card('sign-in')]));
    expect(panelText()).toContain('You changed your answer since Margo drew this');
    expect(document.activeElement).toBe(box);
    expect(box.value).toBe('Half typed');
  });

  it('closes when its step is no longer drawn (behind the scenes switched off)', () => {
    openLarge();
    const toggle = $<HTMLInputElement>('.plan-flow__switch-input');
    toggle.checked = true;
    toggle.dispatchEvent(new Event('change'));
    step('retry').click();
    expect($('.plan-flow__panel').hidden).toBe(false);
    toggle.checked = false;
    toggle.dispatchEvent(new Event('change'));
    expect($('.plan-flow__panel').hidden).toBe(true);
    expect($('.plan-flow').classList.contains('is-open')).toBe(false);
  });

  it('words typed on a step Margo takes out stay on show, with its name, until put away', () => {
    openLarge();
    step('home').click();
    const box = $<HTMLTextAreaElement>('.plan-flow__talk-box');
    type(box, 'Show it on the fridge too');
    box.focus();
    const fewer = { ...base, flow: { ...base.flow!, steps: base.flow!.steps.filter((one) => one.id !== 'home').map((one) => (one.next === 'home' ? { ...one, next: 'end' } : one)) } };
    part.update(view(fewer, WAITING()));
    expect($('.plan-flow__panel').hidden).toBe(true);
    expect($('.plan-flow__notes').textContent).toContain('Margo took the step “You see it ticked off” out. What you typed there:');
    expect($('.plan-flow__note-words').textContent).toBe('Show it on the fridge too');
    expect(document.activeElement).toBe($('.plan-flow__note'));
    buttonIn('.plan-flow__notes', 'Put away').click();
    expect($('.plan-flow__notes').hidden).toBe(true);
  });
});

describe('behind the scenes', () => {
  it('is off by default, a switch; a changed answer only hidden steps rest on marks it until it is on', () => {
    const questions = [answered('data-storage'), card('sign-in'), answered('retry-card', { changedSinceBlueprint: true })];
    expect(changesBehind(redrawn(), questions)).toBe(1);
    openLarge(redrawn(), questions);
    const toggle = $<HTMLInputElement>('.plan-flow__switch-input');
    expect([toggle.checked, toggle.getAttribute('role'), toggle.type]).toEqual([false, 'switch', 'checkbox']);
    expect(document.querySelector('.plan-flow__step[data-step="retry"]')).toBeNull();
    expect($('.plan-flow__behind-note').hidden).toBe(false);
    expect($('.plan-flow__behind-note').textContent).toBe('You changed 1 answer behind the scenes');
    expect(toggle.getAttribute('aria-describedby')).toBe($('.plan-flow__behind-note').id);
    toggle.checked = true;
    toggle.dispatchEvent(new Event('change'));
    expect($('.plan-flow__behind-note').hidden).toBe(true);
    expect(toggle.hasAttribute('aria-describedby')).toBe(false);
    expect(step('retry').getAttribute('aria-label')).toContain('Behind the scenes: It tries again');
    expect(node('retry').classList.contains('is-changed')).toBe(true);
  });

  it('counts a change only when every step resting on it is behind the scenes', () => {
    // "It tries again" is behind; "Their phone keeps the tick" is shown, and rests on the same card.
    const shared = redrawn((one) => (one.id === 'hold' ? { ...one, decidedBy: ['retry-card'] } : one));
    expect(changesBehind(shared, [answered('retry-card', { changedSinceBlueprint: true })])).toBe(0);
    expect(changesBehind(redrawn(), [answered('retry-card', { changedSinceBlueprint: true })])).toBe(1);
    expect(changesBehind(redrawn(), [answered('data-storage', { changedSinceBlueprint: true })])).toBe(0);
  });
});

describe('Play', () => {
  it('walks the usual way with Next step, waits at the decision, and goes the way picked', () => {
    openLarge();
    next();
    expect(lit()).toEqual(['start']);
    for (let press = 0; press < 6; press += 1) next();
    expect(lit()).toEqual(['signal']);
    expect($('.plan-flow__caption').textContent).toBe('7Signal in the shop? Pick a way to go on:');
    expect($('.plan-flow__branch').hidden).toBe(false);
    expect([...document.querySelectorAll('.plan-flow__branch button')].map((button) => button.textContent)).toEqual(['Yes', 'No signal']);
    // The ways' words on the road wait too, and the marker sits on the decision.
    expect([pill('signal>update').classList.contains('is-ask'), pill('signal>hold').classList.contains('is-ask')]).toEqual([true, true]);
    const token = $('.plan-flow__token');
    expect([token.getAttribute('visibility'), token.classList.contains('is-wait')]).toEqual(['visible', true]);
    expect(at(token)).toEqual(at(node('signal')));
    // Pressing on while it waits moves nothing.
    next();
    expect(lit()).toEqual(['signal']);
    buttonIn('.plan-flow__branch', 'No signal').click();
    expect($('.plan-flow__branch').hidden).toBe(true);
    expect(pill('signal>hold').classList.contains('is-pick')).toBe(true);
    expect(token.getAttribute('visibility')).toBe('hidden');
    next();
    expect(lit()).toEqual(['hold']);
    expect(document.querySelector('.plan-flow__road--prog.is-walked[data-edge="signal>hold"]')).not.toBeNull();
    expect(document.querySelector('.plan-flow__road--prog.is-walked[data-edge="signal>update"]')).toBeNull();
    // Walked steps are marked, with their check.
    expect(['start', 'add', 'see', 'signal'].map((id) => node(id).classList.contains('is-walked'))).toEqual([true, true, true, true]);
    expect(node('hold').classList.contains('is-walked')).toBe(false);
    const play = buttonIn('.plan-flow__bar', 'Play on');
    expect(play.hasAttribute('aria-pressed')).toBe(false);
  });

  it('a branch\'s words on the road pick the way ahead of time', () => {
    openLarge();
    tap(pill('signal>hold'));
    expect(pill('signal>hold').classList.contains('is-pick')).toBe(true);
    expect($('.plan-flow__caption').textContent).toBe('When Play reaches “Signal in the shop?”, it goes “No signal”.');
    for (let press = 0; press < 8; press += 1) next();
    expect(lit()).toEqual(['hold']);
  });

  it('Play runs on by itself, waits at the decision, goes on once a way is picked, and Pause stops it', () => {
    vi.useFakeTimers();
    openLarge();
    buttonIn('.plan-flow__bar', 'Play').click();
    expect([lit(), $('.plan-flow__play').textContent]).toEqual([['start'], 'Pause']);
    // Six steps on, two of them dashed (they wait longer).
    vi.advanceTimersByTime(FLOW_DWELL_MS * 8);
    expect(lit()).toEqual(['signal']);
    vi.advanceTimersByTime(FLOW_DWELL_MS * 3);
    expect(lit()).toEqual(['signal']);
    buttonIn('.plan-flow__branch', 'Yes').click();
    expect(lit()).toEqual(['update']);
    buttonIn('.plan-flow__bar', 'Pause').click();
    expect($('.plan-flow__play').textContent).toBe('Play on');
    vi.advanceTimersByTime(FLOW_DWELL_MS * 5);
    expect(lit()).toEqual(['update']);
  });

  it('the panel follows Play while it is open', () => {
    openLarge();
    step('start').click();
    next();
    next();
    expect($('.plan-flow__p-title').textContent).toBe('You add oat milk');
    expect(step('add').getAttribute('aria-expanded')).toBe('true');
  });

  it('Start again puts it back before the start', () => {
    openLarge();
    next();
    next();
    buttonIn('.plan-flow__bar', 'Start again').click();
    expect([lit(), $('.plan-flow__play').textContent, $('.plan-flow__caption').textContent]).toEqual([[], 'Play', 'Press Play to walk through it, or tap any step.']);
    expect(document.querySelectorAll('.plan-flow__node.is-walked')).toHaveLength(0);
  });

  it('a way picked for the next walk is kept past the end: Play again takes it', () => {
    openLarge();
    for (let press = 0; press < 7; press += 1) next();
    buttonIn('.plan-flow__branch', 'Yes').click();
    next();
    expect(lit()).toEqual(['update']);
    // Past the decision, the owner picks the other way for next time.
    tap(pill('signal>hold'));
    next();
    next();
    expect([lit(), $('.plan-flow__play').textContent]).toEqual([['end'], 'Play again']);
    for (let press = 0; press < 8; press += 1) next();
    expect(lit()).toEqual(['hold']);
  });

  it('a way picked while the marker moves is kept when it lands', () => {
    const frames = motion();
    openLarge();
    for (let press = 0; press < 6; press += 1) {
      next();
      frames.run(1e9);
    }
    expect(lit()).toEqual(['tick']);
    next();
    // On its way to the decision.
    expect(frames.pending()).toBe(1);
    frames.run(1000 + 100);
    tap(pill('signal>hold'));
    frames.run(1e9);
    expect(lit()).toEqual(['signal']);
    expect($('.plan-flow__branch').hidden).toBe(true);
    expect(pill('signal>hold').classList.contains('is-pick')).toBe(true);
    next();
    frames.run(1e9);
    expect(lit()).toEqual(['hold']);
  });
});

describe('motion', () => {
  it('a redraw glides: mid-way each step is half way, a new one half grown, the lanes between', () => {
    const frames = motion();
    openLarge();
    frames.run(1e9);
    const before = at(node('buzz'));
    const partnerLane = [...document.querySelectorAll('.plan-flow__lane')].find((lane) => lane.textContent === 'YOUR PARTNER')!.querySelector('rect')!;
    const laneBefore = Number(partnerLane.getAttribute('y'));
    const toggle = $<HTMLInputElement>('.plan-flow__switch-input');
    toggle.checked = true;
    toggle.dispatchEvent(new Event('change'));
    frames.run(1000 + FLOW_GLIDE_MS / 2);
    const middle = at(node('buzz'));
    const laneMiddle = Number(partnerLane.getAttribute('y'));
    expect(node('server').getAttribute('transform')).toMatch(/scale\(0\.5\)$/u);
    frames.run(1e9);
    const after = at(node('buzz'));
    const laneAfter = Number(partnerLane.getAttribute('y'));
    expect(after).not.toEqual(before);
    expect(middle[0]).toBeCloseTo((before[0] + after[0]) / 2, 0);
    expect(middle[1]).toBeCloseTo((before[1] + after[1]) / 2, 0);
    expect(laneMiddle).toBeCloseTo((laneBefore + laneAfter) / 2, 0);
    expect(node('server').getAttribute('transform')).not.toContain('scale');
    expect(frames.pending()).toBe(0);
  });

  it('under reduced motion a redraw lands at once and asks for no frames', () => {
    const asked = vi.fn(() => 1);
    vi.stubGlobal('requestAnimationFrame', asked);
    openLarge();
    const before = at(node('buzz'));
    const toggle = $<HTMLInputElement>('.plan-flow__switch-input');
    toggle.checked = true;
    toggle.dispatchEvent(new Event('change'));
    expect(at(node('buzz'))).not.toEqual(before);
    expect(asked).not.toHaveBeenCalled();
  });
});

describe('across reads of the plan', () => {
  it('keeps its elements: the open panel, typed words, the Play position and the switch', () => {
    openLarge();
    const svg = $('.plan-flow__svg');
    const toggle = $<HTMLInputElement>('.plan-flow__switch-input');
    toggle.checked = true;
    toggle.dispatchEvent(new Event('change'));
    next();
    next();
    step('see').click();
    const box = $<HTMLTextAreaElement>('.plan-flow__talk-box');
    type(box, 'Half typed');
    box.focus();
    // A new read: the sign-in card is answered meanwhile.
    part.update(view(base, [card('data-storage'), answered('sign-in')]));
    expect($('.plan-flow__svg')).toBe(svg);
    expect($<HTMLTextAreaElement>('.plan-flow__talk-box')).toBe(box);
    expect(box.value).toBe('Half typed');
    expect(document.activeElement).toBe(box);
    expect($('.plan-flow__panel').hidden).toBe(false);
    expect($<HTMLInputElement>('.plan-flow__switch-input').checked).toBe(true);
    expect(lit()).toEqual(['add']);
    // A new revision with a step gone: Play goes on where it was.
    const fewer = { ...base, flow: { ...base.flow!, steps: base.flow!.steps.filter((one) => one.id !== 'home').map((one) => (one.next === 'home' ? { ...one, next: 'end' } : one)) } };
    part.update(view(fewer, [card('data-storage'), answered('sign-in')]));
    expect(document.querySelector('.plan-flow__step[data-step="home"]')).toBeNull();
    expect(lit()).toEqual(['add']);
    expect(box.value).toBe('Half typed');
  });

  it('refuses a revision with no flow to draw', () => {
    expect(() => part.update(view({ ...base, flow: null }, []))).toThrow(new FlowPartError('the flow part was given revision 2, which has no flow to draw'));
  });
});
