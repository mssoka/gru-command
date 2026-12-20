// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BlueprintFlow, FlowStep } from '../../../src/plans/blueprint-doc.js';
import { exampleDocument, PLAN_EXAMPLES } from '../../mock/plan-examples.js';
import { el } from './dom.js';
import { FlowDiagram, laneName, roadSummary, type PanelContent, type StepState } from './plan-flow.js';

/**
 * The diagram with only a flow (the split of #693's "How it works" so Gru
 * can draw one too): no plan, no cards, no versions, no Margo. A layer
 * gives it the flow and says what a step looks like, the heading, the
 * panel's facts and the words round the road; the drawing, the large view,
 * Play, the panel's frame and the keys are the diagram's own.
 */

/** Pantry Pal's road with the plan taken out of it: no card waits on a
 * step, none decided one. */
const FLOW: BlueprintFlow = (() => {
  const flow = exampleDocument(PLAN_EXAMPLES[0]!).flow!;
  return { ...flow, steps: flow.steps.map((step): FlowStep => ({ ...step, unsure: null, decidedBy: [], requirements: [] })) };
})();

/** The smallest layer: the flow, and plain words. */
class BareFlow extends FlowDiagram {
  home: HTMLElement | null = null;

  constructor(mount: HTMLElement) {
    super(mount, false);
  }

  openWith(flow: BlueprintFlow, opener: HTMLElement | null, play: boolean): void {
    this.drawFlow(flow);
    this.openLarge(opener);
    if (play) this.startPlaying();
  }

  protected stateOf(step: FlowStep): StepState {
    return { dashed: false, chosen: false, sub: step.sub, laneKind: this.laneKind(step), changed: false };
  }

  protected headingText(): string {
    return 'How the pantry works';
  }

  protected paintAround(): void {
    this.paintKey([], this.flow!.steps.some((step) => step.behind));
    this.alt.textContent = roadSummary('How the pantry works', this.flow!, this.layout!.graph, 0, this.layout!.behind, 'Each step follows as a button.');
  }

  protected stepNotes(): readonly string[] {
    return [];
  }

  protected panelContent(step: FlowStep): PanelContent {
    return {
      key: step,
      lane: laneName(this.flow!.lanes, step),
      body: () => {
        const title = el('h4', 'plan-flow__p-title', step.title);
        title.tabIndex = -1;
        return [title, el('p', 'plan-flow__p-what', step.what ?? 'Nothing more.')];
      },
      talk: null,
    };
  }

  protected playWords(step: FlowStep): string {
    return `Now: ${step.title}`;
  }

  protected override homeFocus(): HTMLElement {
    return this.home ?? super.homeFocus();
  }
}

const $ = <T extends Element = HTMLElement>(selector: string): T => {
  const found = document.querySelector<T>(selector);
  if (found === null) throw new Error(`no ${selector}`);
  return found;
};
const barButton = (words: string): HTMLButtonElement =>
  [...document.querySelectorAll<HTMLButtonElement>('.plan-flow__bar button')].find((button) => button.textContent === words)!;

let mount: HTMLElement;
let opener: HTMLButtonElement;
let diagram: BareFlow;

beforeEach(() => {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('reduce'), media: query, addEventListener: () => undefined, removeEventListener: () => undefined }));
  opener = document.createElement('button');
  opener.textContent = 'Open';
  document.body.append(opener);
  mount = document.createElement('div');
  diagram = new BareFlow(mount);
});

afterEach(() => {
  diagram.dispose();
  document.body.replaceChildren();
  document.body.className = '';
  vi.unstubAllGlobals();
});

describe('the diagram with only a flow', () => {
  it('draws the road in the large view with the layer\'s heading, words and key, and no badges', () => {
    diagram.openWith(FLOW, opener, false);
    const layer = $('.plan-flow-layer');
    expect(document.getElementById(layer.getAttribute('aria-labelledby')!)?.textContent).toBe('How the pantry works');
    expect(document.querySelectorAll('.plan-flow__step')).toHaveLength(11);
    expect(document.querySelectorAll('.plan-flow__badge')).toHaveLength(0);
    expect($('.plan-flow__alt').textContent).toContain('How the pantry works, drawn as a road through three lanes');
    expect($('.plan-flow__key').textContent).toBe('Play is herewalkedbehind the scenes');
    expect(document.body.textContent).not.toContain('Margo');
  });

  it('opens a step\'s panel with the layer\'s facts, and walks Play with the layer\'s words', () => {
    diagram.openWith(FLOW, opener, false);
    $<HTMLButtonElement>('.plan-flow__step[data-step="add"]').click();
    expect($('.plan-flow__panel').hidden).toBe(false);
    expect($('.plan-flow__p-head .lbl').textContent).toBe('You');
    expect($('.plan-flow__p-title').textContent).toBe('You add oat milk');
    expect(document.querySelector('.plan-flow__talk')).toBeNull();
    barButton('Next step').click();
    barButton('Next step').click();
    expect($('.plan-flow__caption').textContent).toBe('2Now: You add oat milk');
  });

  it('opens already playing, and closing gives the focus back to what opened it, or to the layer\'s home when that is gone', () => {
    diagram.openWith(FLOW, opener, true);
    expect(barButton('Pause')).toBeDefined();
    $('.plan-flow-layer').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(document.querySelector('.plan-flow-layer')).toBeNull();
    expect(document.activeElement).toBe(opener);
    const home = document.createElement('button');
    document.body.append(home);
    diagram.home = home;
    diagram.openWith(FLOW, opener, false);
    opener.remove();
    $('.plan-flow-layer').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(home);
  });
});
