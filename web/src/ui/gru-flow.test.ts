// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExplainerDocument } from '../../../src/explainers/explainer-doc.js';
import type { FlowLane, FlowStep } from '../../../src/plans/blueprint-doc.js';
import { MOCK_EXPLAINER_ID, mockExplainer } from '../../mock/explainers.js';
import { ChatRefusedError, ChatUnavailableError } from '../lib/chat-client.js';
import { EMPTY_ASK_LINE, UNCONFIRMED_LINE } from '../lib/for-you-ask.js';
import { drawnFromLine, GruFlow, type GruFlowHooks } from './gru-flow.js';

/**
 * Gru's "How it works" drawing as the Blueprint's large view (owner
 * 2026-12-20): lanes, steps, the decision, behind the scenes on request,
 * Play; none of a plan's parts; a step's panel that says what happens, who
 * does it and where it leads; "Ask Gru about this step" that keeps the
 * words when they do not go; the foot that says what Gru read and when.
 */

const DRAWING = mockExplainer(MOCK_EXPLAINER_ID)!;

interface Harness {
  readonly view: GruFlow;
  readonly opener: HTMLButtonElement;
  readonly home: HTMLButtonElement;
  readonly asks: Array<[string, FlowStep]>;
  readonly toChat: ReturnType<typeof vi.fn>;
}

let answer: () => Promise<{ readonly at: string | null }>;

function make(extra: Partial<GruFlowHooks> = {}, drawing: ExplainerDocument = DRAWING): Harness {
  const mount = document.createElement('div');
  const opener = document.createElement('button');
  const home = document.createElement('button');
  document.body.append(mount, opener, home);
  const asks: Array<[string, FlowStep]> = [];
  const toChat = vi.fn();
  const view = new GruFlow(mount, drawing, {
    ask: (text, step) => {
      asks.push([text, step]);
      return answer();
    },
    toChat,
    home: () => home,
    ...extra,
  });
  return { view, opener, home, asks, toChat };
}

const layer = (): HTMLElement => document.querySelector<HTMLElement>('.plan-flow-layer')!;
const inLayer = <T extends Element = HTMLElement>(selector: string): T => layer().querySelector<T>(selector)!;
const stepButton = (id: string): HTMLButtonElement => inLayer(`.plan-flow__step[data-step="${id}"]`);
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function openAt(h: Harness, step: string): void {
  h.view.open(h.opener);
  stepButton(step).click();
}

beforeEach(() => {
  document.body.replaceChildren();
  answer = () => Promise.resolve({ at: '2026-12-20T14:06:00.000Z' });
});

afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe("Gru's drawing in the large view", () => {
  it('opens with the title, the lanes, the road and the key; no plan parts; the foot names what Gru read and when', () => {
    const h = make();
    h.view.open(h.opener);
    expect(layer().getAttribute('role')).toBe('dialog');
    expect(inLayer('.plan-flow__heading').textContent).toBe('How a heist gets merged');
    expect(inLayer('.plan-flow__head-note').textContent).toBe('YouGruMinionsPerkinsGC');
    expect(layer().querySelectorAll('.plan-flow__step')).toHaveLength(7);
    expect(layer().querySelectorAll('.plan-flow__badge')).toHaveLength(0);
    expect(inLayer('.plan-flow__notes').hidden).toBe(true);
    expect(inLayer('.plan-flow__key').textContent).toBe('Play is herewalkedbehind the scenes');
    expect(layer().textContent).not.toMatch(/Margo|Change this step|version|changed since/u);
    expect(inLayer('.gru-flow__from').textContent).toMatch(
      /^Drawn from: docs\/HEISTS\.md, src\/dispatch\/perkins-review\/policy\.ts, the board · Gru drew it on 20 December 2026 at \d\d:\d\d$/u,
    );
  });

  it('shows the steps behind the scenes on request', () => {
    const h = make();
    h.view.open(h.opener);
    const behind = inLayer<HTMLInputElement>('.plan-flow__switch input');
    behind.click();
    expect(layer().querySelectorAll('.plan-flow__step')).toHaveLength(9);
    stepButton('tests').click();
    expect(inLayer('.gru-flow__facts').textContent).toBe('Who does itGC, behind the scenesWhere it leadsNext: Perkins passes it?');
  });

  it('a step behind the scenes is done by the app the drawing is about, named; with no app lane, by no one named', () => {
    const lanes = (change: (lane: FlowLane) => FlowLane): ExplainerDocument => ({ ...DRAWING, flow: { ...DRAWING.flow, lanes: DRAWING.flow.lanes.map(change) } });
    const who = (drawing: ExplainerDocument): string => {
      document.body.replaceChildren();
      const h = make({}, drawing);
      h.view.open(h.opener);
      inLayer<HTMLInputElement>('.plan-flow__switch input').click();
      stepButton('ci').click();
      return inLayer('.gru-flow__facts dd').textContent ?? '';
    };
    // The owner's own product: its name, never GC.
    expect(who(lanes((lane) => (lane.app === true ? { ...lane, name: 'Shop app' } : lane)))).toBe('Shop app, behind the scenes');
    expect(who(lanes((lane) => ({ ...lane, app: false })))).toBe('Behind the scenes');
  });

  it("a step's panel says what happens, who does it and where it leads", () => {
    const h = make();
    openAt(h, 'review');
    const panel = inLayer('.plan-flow__panel');
    expect(inLayer('.plan-flow__p-title').textContent).toBe('Perkins passes it?');
    expect(panel.textContent).toContain('Perkins reviews the change against the heist and the review policy.');
    expect(inLayer('.gru-flow__facts').textContent).toBe(
      'Who does itPerkinsWhere it leadsIt goes one of two ways:Passes → A pull request opensNeeds work → A minion builds it in a copy of the repository',
    );
    stepButton('heist').click();
    expect(inLayer('.gru-flow__facts').textContent).toBe('Who does itGruWhere it leadsNext: A minion builds it in a copy of the repository');
    stepButton('done').click();
    expect(inLayer('.gru-flow__facts').textContent).toBe('Who does itGCWhere it leadsHere it ends.');
  });

  it('Play opens it playing and stops at the decision with its ways to pick', async () => {
    vi.useFakeTimers();
    const h = make();
    h.view.open(h.opener, true);
    expect(inLayer('.plan-flow__play').textContent).toContain('Pause');
    await vi.runAllTimersAsync();
    const ways = [...layer().querySelectorAll<HTMLButtonElement>('.plan-flow__branch button')].map((button) => button.textContent);
    expect(ways).toEqual(['Passes', 'Needs work']);
  });

  it('Escape gives the focus back to what opened it; when that is gone, to the drawing’s Open button now', () => {
    const h = make();
    h.view.open(h.opener);
    layer().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(document.querySelector('.plan-flow-layer')).toBeNull();
    expect(document.activeElement).toBe(h.opener);
    h.view.open(h.opener);
    h.opener.remove();
    layer().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(document.activeElement).toBe(h.home);
  });

  it('the foot says when Gru drew it only when the time reads', () => {
    expect(drawnFromLine({ sources: ['a', 'b'], createdAt: 'not a time' })).toBe('Drawn from: a, b');
  });
});

describe('Ask Gru about this step', () => {
  const box = (): HTMLTextAreaElement => inLayer<HTMLTextAreaElement>('.plan-flow__talk-box');
  const status = (): string => inLayer('.plan-flow__talk-status').textContent ?? '';
  const askButton = (): HTMLButtonElement => inLayer<HTMLButtonElement>('.gru-flow__ask .plan-flow__acts button');
  const toChatButton = (): HTMLButtonElement => inLayer<HTMLButtonElement>('.gru-flow__to-chat');

  it('is a labelled box with a named button', () => {
    const h = make();
    openAt(h, 'review');
    expect(document.querySelector(`label[for="${box().id}"]`)?.textContent).toBe('Ask Gru about this step');
    expect(askButton().getAttribute('aria-label')).toBe('Ask Gru about: Perkins passes it?');
    expect(toChatButton().hidden).toBe(true);
  });

  it('an empty box says so and sends nothing', () => {
    const h = make();
    openAt(h, 'review');
    box().value = '   ';
    askButton().click();
    expect(status()).toBe(EMPTY_ASK_LINE);
    expect(h.asks).toEqual([]);
  });

  it('sent: the words go with the step, the box empties, the line says where the answer comes, and Go to the chat gets there', async () => {
    const h = make();
    openAt(h, 'review');
    box().value = '  What does Perkins look at first?  ';
    box().dispatchEvent(new Event('input'));
    askButton().click();
    expect(status()).toBe('Sending to Gru…');
    expect(box().readOnly).toBe(true);
    // Resting, not disabled, so it keeps the focus; a second press sends nothing more.
    expect([askButton().disabled, askButton().getAttribute('aria-disabled')]).toEqual([false, 'true']);
    askButton().click();
    await settle();
    expect(h.asks.map(([text, step]) => [text, step.id])).toEqual([['What does Perkins look at first?', 'review']]);
    expect(status()).toBe('Sent. Gru answers in the chat, under your question.');
    expect(box().value).toBe('');
    expect(box().readOnly).toBe(false);
    expect(toChatButton().hidden).toBe(false);
    // The draft went with it: back on the step, the box is empty.
    stepButton('heist').click();
    stepButton('review').click();
    expect(box().value).toBe('');
    box().value = 'x';
    askButton().click();
    await settle();
    toChatButton().click();
    expect(document.querySelector('.plan-flow-layer')).toBeNull();
    expect(h.toChat).toHaveBeenCalledTimes(1);
  });

  it('⌘Enter sends', async () => {
    const h = make();
    openAt(h, 'review');
    box().value = 'Why two ways?';
    box().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true }));
    await settle();
    expect(h.asks.map(([text]) => text)).toEqual(['Why two ways?']);
  });

  it('a refusal keeps the words and says what happened', async () => {
    answer = () => Promise.reject(new ChatRefusedError('about_not_found', 'Gru no longer has this drawing, so nothing was sent'));
    const h = make();
    openAt(h, 'review');
    box().value = 'Still there?';
    askButton().click();
    await settle();
    expect(status()).toBe('Not sent: Gru no longer has this drawing, so nothing was sent Your words are still here.');
    expect(box().value).toBe('Still there?');
    expect(box().readOnly).toBe(false);
    expect([askButton().disabled, askButton().getAttribute('aria-disabled')]).toEqual([false, null]);
    expect(toChatButton().hidden).toBe(true);
  });

  it('a chat that is not connected keeps the words and says so', () => {
    const h = make({
      ask: () => {
        throw new ChatUnavailableError('Gru’s chat is not connected, so nothing was sent.');
      },
    });
    openAt(h, 'review');
    box().value = 'Hello?';
    askButton().click();
    expect(status()).toBe('Not sent: Gru’s chat is not connected, so nothing was sent. Your words are still here.');
    expect(box().value).toBe('Hello?');
    expect([askButton().disabled, askButton().getAttribute('aria-disabled')]).toEqual([false, null]);
  });

  it('no answer for a while: the line says Gru has not confirmed it yet', async () => {
    vi.useFakeTimers();
    answer = () => new Promise(() => {});
    const h = make({ confirmWaitMs: 1_000 });
    openAt(h, 'review');
    box().value = 'Anyone?';
    askButton().click();
    await vi.advanceTimersByTimeAsync(999);
    expect(status()).toBe('Sending to Gru…');
    await vi.advanceTimersByTimeAsync(1);
    expect(status()).toBe(UNCONFIRMED_LINE);
    expect(box().value).toBe('Anyone?');
  });
});
