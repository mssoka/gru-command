/**
 * The card one of Gru's "How it works" drawings makes in his chat (owner
 * 2026-12-20; docs/UI.md "How it works in Gru's chat"): where the owner
 * asked, at its place in the stream and again on every replay. It shows the
 * title, how many steps, a small still picture of the road, **Open** and
 * **▶ Play**. The page reads the drawing by id for the picture; the card
 * reads fine before it comes, and when it cannot come it says why and
 * offers to try again (never an empty box). Open and Play wait for it.
 *
 * Drawings are read once per page and kept by id: a replay draws its card
 * again at once. Each card has its own diagram (./gru-flow.ts), and the
 * large view belongs to the diagram, not to the chat's DOM, so a chat that
 * draws itself again (a reconnect's replay) or a board push leaves an open
 * view where it is; closing it then gives the focus to this drawing's Open
 * button as the chat shows it now.
 */

import type { ExplainerDocument } from '../../../src/explainers/explainer-doc.js';
import type { FlowStep } from '../../../src/plans/blueprint-doc.js';
import { MAX_ABOUT_TITLE_CHARS, type ChatAbout, type ExplainerFrame } from '../lib/protocol.js';
import { el } from './dom.js';
import { GruFlow } from './gru-flow.js';

export interface GruDrawingsHooks {
  /** Read a drawing by id (ExplainerClient.get): rejects with why not, in words. */
  readonly read: (id: string) => Promise<ExplainerDocument>;
  /** Send the owner's words about a step to Gru's chat (ChatClient.ask). */
  readonly ask: (text: string, about: ChatAbout) => Promise<{ readonly at: string | null }>;
  /** Bring the chat into view with the focus in its box. */
  readonly openChat: () => void;
}

type Reading =
  | { readonly kind: 'loading'; readonly done: Promise<ExplainerDocument | null> }
  | { readonly kind: 'ready'; readonly drawing: ExplainerDocument }
  | { readonly kind: 'failed'; readonly why: string };

interface Card {
  readonly id: string;
  readonly title: string;
  readonly root: HTMLElement;
  readonly picture: HTMLElement;
  readonly open: HTMLButtonElement;
  readonly play: HTMLButtonElement;
  view: GruFlow | null;
}

const NOT_READY = 'Gru’s chat is not ready on this page, so the drawing cannot be read.';

/** "How a heist gets merged · Perkins reviews it", as the chip says it. */
export function stepAboutTitle(drawing: string, step: string): string {
  const title = `${drawing} · ${step}`;
  return title.length <= MAX_ABOUT_TITLE_CHARS ? title : `${title.slice(0, MAX_ABOUT_TITLE_CHARS - 1)}…`;
}

export class GruDrawings {
  private hooks: GruDrawingsHooks | null = null;
  private readonly readings = new Map<string, Reading>();
  private readonly cards = new Set<Card>();

  /** The page's way to read drawings and to Gru's chat (main.ts, per pairing). */
  bind(hooks: GruDrawingsHooks | null): void {
    this.hooks = hooks;
    // A drawing that could not be read may be read now.
    for (const [id, reading] of [...this.readings]) if (reading.kind === 'failed') this.readings.delete(id);
  }

  /** The card for a drawing's frame. */
  card(frame: Pick<ExplainerFrame, 'id' | 'title' | 'steps'>): HTMLElement {
    this.sweep();
    const root = el('article', 'gru-card');
    root.dataset.explainer = frame.id;
    root.setAttribute('aria-label', `How it works: ${frame.title}`);
    const head = el('p', 'gru-card__head');
    const mark = el('span', 'gru-card__icon', '🗺');
    mark.setAttribute('aria-hidden', 'true');
    head.append(mark, el('span', 'gru-card__title', frame.title), el('span', 'gru-card__count', ` · ${frame.steps} ${frame.steps === 1 ? 'step' : 'steps'}`));
    const picture = el('div', 'gru-card__picture');
    const open = el('button', 'plan-flow__btn plan-flow__btn--2 gru-card__open', 'Open');
    open.type = 'button';
    open.setAttribute('aria-label', `Open ${frame.title}`);
    open.setAttribute('aria-haspopup', 'dialog');
    const play = el('button', 'plan-flow__btn gru-card__play');
    play.type = 'button';
    const glyph = el('span', 'gru-card__glyph', '▶');
    glyph.setAttribute('aria-hidden', 'true');
    play.append(glyph, ' Play');
    play.setAttribute('aria-label', `Play ${frame.title}`);
    play.setAttribute('aria-haspopup', 'dialog');
    const acts = el('div', 'gru-card__acts');
    acts.append(open, play);
    root.append(head, picture, acts);
    const card: Card = { id: frame.id, title: frame.title, root, picture, open, play, view: null };
    this.cards.add(card);
    open.addEventListener('click', () => void this.openCard(card, open, false));
    play.addEventListener('click', () => void this.openCard(card, play, true));
    this.paint(card);
    if (this.readings.get(frame.id) === undefined) void this.read(frame.id);
    return root;
  }

  /** The drawing, read once (again after a failure). */
  private read(id: string): Promise<ExplainerDocument | null> {
    const known = this.readings.get(id);
    if (known?.kind === 'ready') return Promise.resolve(known.drawing);
    if (known?.kind === 'loading') return known.done;
    const hooks = this.hooks;
    if (hooks === null) {
      this.readings.set(id, { kind: 'failed', why: NOT_READY });
      this.paintAll(id);
      return Promise.resolve(null);
    }
    const done = hooks.read(id).then(
      (drawing) => {
        this.readings.set(id, { kind: 'ready', drawing });
        return drawing;
      },
      (error: unknown) => {
        this.readings.set(id, { kind: 'failed', why: error instanceof Error && error.message !== '' ? error.message : 'GC did not send it.' });
        return null;
      },
    ).finally(() => this.paintAll(id));
    this.readings.set(id, { kind: 'loading', done });
    this.paintAll(id);
    return done;
  }

  private paintAll(id: string): void {
    for (const card of this.cards) if (card.id === id) this.paint(card);
  }

  /** The picture as the drawing's reading stands: waiting, drawn, or why not. */
  private paint(card: Card): void {
    const reading = this.readings.get(card.id) ?? null;
    card.root.classList.toggle('is-failed', reading?.kind === 'failed');
    card.root.setAttribute('aria-busy', String(reading === null || reading.kind === 'loading'));
    if (reading?.kind === 'ready') {
      if (card.view === null) {
        card.picture.replaceChildren();
        card.view = new GruFlow(card.picture, reading.drawing, this.viewHooks(card, reading.drawing));
      }
      return;
    }
    if (reading?.kind === 'failed') {
      const box = el('div', 'gru-card__failed');
      const again = el('button', 'plan-flow__btn plan-flow__btn--2 plan-flow__btn--sm gru-card__again', 'Try again');
      again.type = 'button';
      again.setAttribute('aria-label', `Try again to show the picture of ${card.title}`);
      again.addEventListener('click', () => {
        this.readings.delete(card.id);
        void this.read(card.id).then(() => this.focusAfterRetry(card));
      });
      const line = el('p', 'gru-card__why', `The picture did not load: ${reading.why}`);
      line.setAttribute('role', 'status');
      box.append(line, again);
      card.picture.replaceChildren(box);
      return;
    }
    card.picture.replaceChildren(el('p', 'gru-card__wait', 'Drawing the road…'));
  }

  /** After Try again the focus stays on the card: on Open once the picture
   * is there, on Try again when it failed again. */
  private focusAfterRetry(card: Card): void {
    if (!card.root.isConnected) return;
    const target = card.root.querySelector<HTMLElement>('.gru-card__again') ?? card.open;
    target.focus({ preventScroll: true });
  }

  /** Open (or Play): at once when the drawing is here, else once it comes. */
  private async openCard(card: Card, from: HTMLButtonElement, play: boolean): Promise<void> {
    if (this.readings.get(card.id)?.kind === 'failed') this.readings.delete(card.id);
    const drawing = await this.read(card.id);
    if (drawing === null || card.view === null || !card.root.isConnected) return;
    // Another card's view may have opened meanwhile: one large view at a time.
    if ([...this.cards].some((other) => other.view?.isOpen === true)) return;
    card.view.open(from, play);
  }

  private viewHooks(card: Card, drawing: ExplainerDocument): ConstructorParameters<typeof GruFlow>[2] {
    return {
      ask: (text: string, step: FlowStep) => {
        const hooks = this.hooks;
        if (hooks === null) throw new Error(NOT_READY);
        return hooks.ask(text, { kind: 'explainer', id: drawing.id, step: step.id, title: stepAboutTitle(drawing.title, step.title) });
      },
      toChat: () => this.hooks?.openChat(),
      home: () => this.home(card.id),
      closed: () => this.sweep(),
    };
  }

  /** This drawing's Open button as the chat shows it now (the newest card). */
  private home(id: string): HTMLElement | null {
    const shown = [...this.cards].filter((card) => card.id === id && card.root.isConnected);
    return shown.at(-1)?.open ?? null;
  }

  /** Cards the chat no longer shows (a replay drew it again) are forgotten,
   * unless their large view is still open. Not disposed: a New chat that
   * fails puts the old conversation back, cards and all. */
  private sweep(): void {
    for (const card of [...this.cards]) {
      if (!card.root.isConnected && card.view?.isOpen !== true) this.cards.delete(card);
    }
  }
}
