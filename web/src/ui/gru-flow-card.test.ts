// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ExplainerDocument } from '../../../src/explainers/explainer-doc.js';
import { MOCK_EXPLAINER_ID, mockExplainer } from '../../mock/explainers.js';
import { ExplainerReadError } from '../lib/explainer-client.js';
import { MAX_ABOUT_TITLE_CHARS, type ChatAbout } from '../lib/protocol.js';
import { GruDrawings, stepAboutTitle, type GruDrawingsHooks } from './gru-flow-card.js';

/**
 * The card one of Gru's drawings makes in his chat (owner 2026-12-20): the
 * title, the step count, a still picture of the road, Open and Play; it
 * reads before the picture comes and says why when it cannot come, with a
 * way to try again; Open and Play open the large view; a question about a
 * step names the step for the chat's chip.
 */

const DRAWING = mockExplainer(MOCK_EXPLAINER_ID)!;
const FRAME = { id: DRAWING.id, title: DRAWING.title, steps: 7 } as const;

interface Pending {
  resolve: (drawing: ExplainerDocument) => void;
  reject: (error: Error) => void;
}

let reads: Pending[];
let asked: Array<[string, ChatAbout]>;
let chats: number;

const hooks = (): GruDrawingsHooks => ({
  read: () => new Promise<ExplainerDocument>((resolve, reject) => reads.push({ resolve, reject })),
  ask: (text, about) => {
    asked.push([text, about]);
    return Promise.resolve({ at: null });
  },
  openChat: () => {
    chats += 1;
  },
});

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
const button = (card: HTMLElement, name: string): HTMLButtonElement =>
  [...card.querySelectorAll('button')].find((node) => node.getAttribute('aria-label') === name)!;
const layer = (): HTMLElement | null => document.querySelector<HTMLElement>('.plan-flow-layer');

function shown(drawings: GruDrawings): HTMLElement {
  const card = drawings.card(FRAME);
  document.body.append(card);
  return card;
}

beforeEach(() => {
  document.body.replaceChildren();
  reads = [];
  asked = [];
  chats = 0;
});

afterEach(() => {
  layer()?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  document.body.replaceChildren();
});

describe("Gru's drawing card", () => {
  it('names the drawing and its steps, and reads before the picture comes', () => {
    const drawings = new GruDrawings();
    drawings.bind(hooks());
    const card = shown(drawings);
    expect(card.getAttribute('aria-label')).toBe('How it works: How a heist gets merged');
    expect(card.querySelector('.gru-card__head')!.textContent).toBe('🗺How a heist gets merged · 7 steps');
    expect(card.querySelector('.gru-card__icon')!.getAttribute('aria-hidden')).toBe('true');
    expect(card.querySelector('.gru-card__wait')!.textContent).toBe('Drawing the road…');
    expect(card.getAttribute('aria-busy')).toBe('true');
    expect(button(card, 'Open How a heist gets merged').textContent).toBe('Open');
    expect(button(card, 'Play How a heist gets merged').textContent).toBe('▶ Play');
    expect(drawings.card({ ...FRAME, steps: 1 }).querySelector('.gru-card__count')!.textContent).toBe(' · 1 step');
  });

  it('draws the picture once it comes: the road, no step to tab to', async () => {
    const drawings = new GruDrawings();
    drawings.bind(hooks());
    const card = shown(drawings);
    reads[0]!.resolve(DRAWING);
    await settle();
    expect(card.getAttribute('aria-busy')).toBe('false');
    expect(card.querySelector('.gru-card__wait')).toBeNull();
    expect(card.querySelector('.gru-card__picture .plan-flow__svg')).not.toBeNull();
    expect(card.querySelectorAll('.plan-flow__badge')).toHaveLength(0);
  });

  it('when the picture cannot come it says why and offers to try again; Try again draws it and keeps the focus on the card', async () => {
    const drawings = new GruDrawings();
    drawings.bind(hooks());
    const card = shown(drawings);
    reads[0]!.reject(new ExplainerReadError('unreachable', 'GC did not answer.'));
    await settle();
    expect(card.classList.contains('is-failed')).toBe(true);
    expect(card.querySelector('.gru-card__why')!.textContent).toBe('The picture did not load: GC did not answer.');
    expect(card.querySelector('.gru-card__why')!.getAttribute('role')).toBe('status');
    button(card, 'Try again to show the picture of How a heist gets merged').click();
    expect(card.querySelector('.gru-card__wait')!.textContent).toBe('Drawing the road…');
    reads[1]!.resolve(DRAWING);
    await settle();
    expect(card.querySelector('.gru-card__picture .plan-flow__svg')).not.toBeNull();
    expect(document.activeElement).toBe(button(card, 'Open How a heist gets merged'));
  });

  it('a page whose chat is not ready says so on the card', () => {
    const card = shown(new GruDrawings());
    expect(card.querySelector('.gru-card__why')!.textContent).toBe(
      'The picture did not load: Gru’s chat is not ready on this page, so the drawing cannot be read.',
    );
  });

  it('a replay draws the card again from the drawing already read', async () => {
    const drawings = new GruDrawings();
    drawings.bind(hooks());
    shown(drawings);
    reads[0]!.resolve(DRAWING);
    await settle();
    document.body.replaceChildren();
    const again = shown(drawings);
    expect(reads).toHaveLength(1);
    expect(again.querySelector('.plan-flow__svg')).not.toBeNull();
  });

  it('Open pressed before the picture comes opens the view once it does; Escape gives the focus back to Open', async () => {
    const drawings = new GruDrawings();
    drawings.bind(hooks());
    const card = shown(drawings);
    const open = button(card, 'Open How a heist gets merged');
    open.click();
    expect(layer()).toBeNull();
    reads[0]!.resolve(DRAWING);
    await settle();
    expect(layer()!.querySelector('.plan-flow__heading')!.textContent).toBe('How a heist gets merged');
    layer()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(layer()).toBeNull();
    expect(document.activeElement).toBe(open);
  });

  it('Play opens the view already playing', async () => {
    const drawings = new GruDrawings();
    drawings.bind(hooks());
    const card = shown(drawings);
    reads[0]!.resolve(DRAWING);
    await settle();
    button(card, 'Play How a heist gets merged').click();
    await settle();
    expect(layer()!.querySelector('.plan-flow__play')!.textContent).toContain('Pause');
  });

  it('closing after the chat drew itself again gives the focus to the new card’s Open', async () => {
    const drawings = new GruDrawings();
    drawings.bind(hooks());
    const card = shown(drawings);
    reads[0]!.resolve(DRAWING);
    await settle();
    button(card, 'Open How a heist gets merged').click();
    await settle();
    card.remove();
    const again = shown(drawings);
    layer()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(document.activeElement).toBe(button(again, 'Open How a heist gets merged'));
  });

  it('a question about a step names the drawing and the step; Go to the chat opens the chat', async () => {
    const drawings = new GruDrawings();
    drawings.bind(hooks());
    const card = shown(drawings);
    reads[0]!.resolve(DRAWING);
    await settle();
    button(card, 'Open How a heist gets merged').click();
    await settle();
    layer()!.querySelector<HTMLButtonElement>('.plan-flow__step[data-step="review"]')!.click();
    layer()!.querySelector<HTMLTextAreaElement>('.plan-flow__talk-box')!.value = 'What does Perkins look at first?';
    layer()!.querySelector<HTMLButtonElement>('.gru-flow__ask .plan-flow__acts button')!.click();
    await settle();
    expect(asked).toEqual([[
      'What does Perkins look at first?',
      { kind: 'explainer', id: MOCK_EXPLAINER_ID, step: 'review', title: 'How a heist gets merged · Does Perkins pass it?' },
    ]]);
    layer()!.querySelector<HTMLButtonElement>('.gru-flow__to-chat')!.click();
    expect(layer()).toBeNull();
    expect(chats).toBe(1);
  });

  it('the chip title is cut to what the chat keeps', () => {
    const title = stepAboutTitle('d'.repeat(MAX_ABOUT_TITLE_CHARS), 's'.repeat(40));
    expect(title).toHaveLength(MAX_ABOUT_TITLE_CHARS);
    expect(title.endsWith('…')).toBe(true);
    expect(stepAboutTitle('A', 'B')).toBe('A · B');
  });
});

describe('a bound page reads again what failed before', () => {
  it('bind() forgets failed readings', async () => {
    const drawings = new GruDrawings();
    shown(drawings);
    drawings.bind(hooks());
    document.body.replaceChildren();
    const card = shown(drawings);
    expect(reads).toHaveLength(1);
    expect(card.querySelector('.gru-card__wait')).not.toBeNull();
  });
});
