/**
 * The question deck (Plan room, #693; docs/PLAN-ROOM.md, "The question
 * deck"): Margo's cards, one at a time, the way the owner approved them in
 * the demo ("Deck feel: as demoed").
 *
 * Margo's pick is shown and pre-selected, so agreeing is one tap. "Lock it
 * in" stamps the card, it flies off and the next one springs up. "Your
 * call, Margo" and "Park it" are always there. One "Add context or ask" box
 * takes the owner's own words: they go along with the answer as its note,
 * or "Ask Margo first" sends them as a question about the card without
 * answering it. The end screen lists every answer of the sitting, each with
 * Change. The dots at the top, Previous and Next move to any question
 * without answering or parking the one left (#820).
 *
 * The page owns the network: every answer, park and question goes through
 * its handlers, and a card leaves the deck only once its handler resolved.
 * A handler that rejects leaves the card where it is with a line saying
 * what happened. The motion is decoration over those state changes and is
 * off when the system asks for reduced motion. State lives in
 * ../lib/plan-deck.ts.
 */

import '../styles/plan-deck.css';
import {
  PLANNER_NAME,
  PLAN_ANSWER_TEXT_MAX_CHARS,
  PLAN_MESSAGE_MAX_CHARS,
  PLAN_NOTE_MAX_CHARS,
  actionRefused,
  answerSaved,
  askSent,
  askedBefore,
  beginAction,
  boxIsNote,
  cancelChange,
  choicesOf,
  choose,
  chooseNumber,
  createDeck,
  deckKeyCommand,
  deckOrder,
  deckPlaces,
  deckScreen,
  describeAnswer,
  draftFor,
  isBoard,
  jumpTo,
  mergeQuestions,
  parkSaved,
  pendingAnswer,
  selectedChoice,
  setNote,
  setWords,
  skipGone,
  stampFor,
  startChange,
  withProblem,
  yourCallAnswer,
  type CardDraft,
  type CardNotice,
  type DeckCommand,
  type DeckPlace,
  type DeckPlaceStatus,
  type DeckScreen,
  type PlanAnswerJson,
  type PlanDeckState,
  type PlanQuestionJson,
  type SittingAnswer,
  type Stamp,
} from '../lib/plan-deck.js';
import { el } from './dom.js';
import type { PictureTile } from './plan-pictures.js';

export type { CardDraft, CardNotice, PlanAnswerJson, PlanQuestionJson } from '../lib/plan-deck.js';

export interface PlanDeckOptions {
  readonly planName: string;
  /** The API's cards (`GET /api/plans/:id` `questions`), every status. */
  readonly questions: readonly PlanQuestionJson[];
  /** What the owner typed in an earlier sitting and did not send, from
   * `PlanDeckHandle.drafts()`: closing the deck never drops typed words. */
  readonly drafts?: Readonly<Record<string, CardDraft>>;
  /** The lines an earlier sitting left on its cards, from
   * `PlanDeckHandle.notices()`: an answer refused after it closed says so. */
  readonly notices?: Readonly<Record<string, CardNotice>>;
  /** The card to open on, by key, in place of the first that waits: one
   * the deck holds (a card that waits or is answered). */
  readonly startAt?: string;
  /** Whether the page draws the current Blueprint's flow diagram (the
   * deck's root carries it as `data-flow`), so the end screen can offer it;
   * `update` carries it again with every read. */
  readonly hasFlow: boolean;
  /** Close the deck and put the flow diagram in view. */
  onShowFlow(): void;
  /** Margo's pictures (web/src/ui/plan-pictures.ts): the figure for a
   * card's pinned refs. Without it no picture is shown. */
  readonly figure?: (place: string, refs: readonly string[], label?: string) => HTMLElement;
  /** An option's picture, as one part of its tile: on a card whose options
   * carry pictures each option is one tile, its name, what it means and its
   * picture, and the whole tile picks it. Without it no option's picture is
   * shown. */
  readonly tile?: (place: string, refs: readonly string[], label: string) => PictureTile;
  /** Mount a native decision board (#745) in place of the generic options
   * tile group, for an `options` card carrying `card.board`. */
  readonly board?: (root: HTMLElement, question: PlanQuestionJson) => void;
  /** Whether the deck's own actions (parking) are off, on an archived plan or
   * an older Blueprint revision shown read-only. */
  readonly readOnly?: () => boolean;
  /** Record the answer: the page POSTs `/answer` with the card's
   * `cardRevision`. Reject with an Error carrying `code` to refuse. */
  onAnswer(question: PlanQuestionJson, answer: PlanAnswerJson, note: string | null): Promise<void>;
  onPark(question: PlanQuestionJson): Promise<void>;
  /** Send the owner's words to Margo as a message with this card's key. */
  onAsk(question: PlanQuestionJson, text: string): Promise<void>;
  /** Ask Research about this waiting card: the page puts the question
   * before the owner and sends only words they pressed for. */
  onResearch?(question: PlanQuestionJson): void;
  /** Links a conflict card shows to the part it is about, in its place on
   * the Plan page (#693 phase 6): a requirement on the Blueprint, a step in
   * How it works. The page decides which parts of the plan have a place. */
  partLinks?(part: string): readonly { readonly label: string; readonly open: () => void }[];
  onClose(): void;
}

export interface PlanDeckHandle {
  /** The page's cards again: new and changed cards merge in without moving
   * the owner off the card on screen or losing an unsent note. `hasFlow` is
   * whether the page draws the flow diagram now (a first flow can come in
   * while the deck is up). A destroyed deck takes no more updates. */
  update(questions: readonly PlanQuestionJson[], hasFlow: boolean): void;
  /** What the owner typed and has not sent, card by card: the page keeps
   * it for the next sitting (`PlanDeckOptions.drafts`). A deck destroyed
   * while a handler runs still settles it here (a question sent leaves the
   * box empty), so the page reads this when the next sitting starts. */
  drafts(): Readonly<Record<string, CardDraft>>;
  /** The lines on the cards, settled the same way (`PlanDeckOptions.notices`). */
  notices(): Readonly<Record<string, CardNotice>>;
  /** A question an earlier, closed deck of this plan sent about a card got
   * through after this one opened with its words: they leave the box if it
   * still holds them, and the card says Margo was asked. A deck destroyed
   * since still settles it, for the sitting that starts from it. */
  asked(question: PlanQuestionJson, text: string): void;
  /** A decision board in the deck is sending its approval or question
   * (true), and has settled (false): the page sends for it, and the deck
   * moves nowhere until each one sent has settled. */
  sending(on: boolean): void;
  destroy(): void;
}

/** How long a stamp shows before the card flies, and how long it flies. */
/** Under the note box: who reads a note, and that it stays out of the
 * repository (the minions get it for their work only; a review sees it
 * withheld). */
export const NOTE_READERS = `${PLANNER_NAME} and the minions read your note. It stays out of the repository.`;
export const DECK_STAMP_MS = 560;
export const DECK_FLY_MS = 430;
const BURST_MS = 1_500;
const BURST_PIECES = 24;

let mounts = 0;

function button(className: string, text: string, glyph?: string): HTMLButtonElement {
  const node = el('button', className);
  node.type = 'button';
  setLabel(node, text, glyph);
  return node;
}

/** A button's words, with a decorative glyph screen readers skip. */
function setLabel(node: HTMLElement, text: string, glyph?: string): void {
  if (glyph === undefined) {
    node.textContent = text;
    return;
  }
  const mark = el('span', 'plan-deck__glyph', glyph);
  mark.setAttribute('aria-hidden', 'true');
  node.replaceChildren(mark, ` ${text}`);
}

/** The key belongs to an input method's composition (Safari reports the
 * confirming key with keyCode 229 and isComposing false). */
export function isComposing(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229;
}

function reducedMotion(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function screenId(screen: DeckScreen): string {
  if (screen.kind === 'end') return 'end';
  return `${screen.mode}:${screen.question.key}:${screen.question.cardRevision}:${screen.gone?.kind ?? 'open'}`;
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** A dot's state in words, the end of its name. */
const PLACE_WORDS: Readonly<Record<DeckPlaceStatus, string>> = {
  waiting: 'Waiting', parked: 'Parked', answered: 'Answered', gone: 'Taken back',
};

function placeName(place: DeckPlace, position: number, total: number): string {
  const asked = place.question.card.question.trim();
  return `Question ${position} of ${total}: ${asked}${/[.?!…]$/u.test(asked) ? '' : '.'} ${PLACE_WORDS[place.status]}.`;
}

/** The parts of the card on screen that change without drawing it again. */
interface CardParts {
  readonly card: HTMLElement;
  readonly tiles: ReadonlyMap<string, HTMLButtonElement>;
  readonly words: HTMLInputElement | HTMLTextAreaElement | null;
  /** Shown only while it applies (a keep card's "what instead"). */
  readonly wordsWrap: HTMLElement | null;
  readonly notice: HTMLElement;
  /** What the card says besides its name: the context (and why it takes
   * no answer); the line on it joins while it shows. */
  readonly describedBy: string;
  readonly talk: HTMLElement | null;
  readonly box: HTMLTextAreaElement | null;
  readonly toggle: HTMLButtonElement | null;
  /** The box's words go with the answer as its note (else it only asks). */
  readonly isNote: boolean;
  readonly actions: readonly HTMLButtonElement[];
}

class PlanDeck implements PlanDeckHandle {
  private state: PlanDeckState;
  private readonly uid = (mounts += 1);
  private readonly host = el('section', 'plan-deck');
  private readonly title = el('span', 'lbl plan-deck__title');
  private readonly nav = el('div', 'plan-deck__nav');
  private readonly previousStep = button('plan-deck__step', 'Previous', '‹');
  private readonly nextStep = button('plan-deck__step', 'Next');
  private readonly dots = el('div', 'plan-deck__dots');
  private readonly dotOf = new Map<string, HTMLButtonElement>();
  private readonly stage = el('div', 'plan-deck__stage');
  private readonly live = el('p', 'plan-deck__live');
  private readonly keys = el('p', 'plan-deck__keys');
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private parts: CardParts | null = null;
  private shownId = '';
  private boxOpen = false;
  private animating = false;
  /** A decision board's approvals and questions on their way (`sending`):
   * a board can send both at once. */
  private boardSends = 0;
  /** The owner came to this card with the keyboard and has done nothing on
   * it yet: Enter, pressed again to go on, must not answer it (#820). */
  private enterWaits = false;
  private destroyed = false;
  /** The owner has pointed or typed in the deck: their own actions move
   * focus with the card (a click does not focus a button everywhere). */
  private touched = false;
  private startedAt: number | null = null;
  /** Whether the page draws the flow diagram: the end screen offers it. */
  private hasFlow: boolean;
  private cleared: { readonly count: number; readonly seconds: number | null } | null = null;

  constructor(root: HTMLElement, private readonly options: PlanDeckOptions) {
    if (root.querySelector(':scope > .plan-deck') !== null) {
      throw new Error('mountPlanDeck: this element already holds a question deck; destroy that one first');
    }
    this.state = createDeck(options.questions, options.drafts, options.notices, options.startAt ?? null);
    this.hasFlow = options.hasFlow;
    this.host.setAttribute('aria-label', `${PLANNER_NAME}'s questions on ${options.planName}`);
    this.host.dataset['flow'] = String(options.hasFlow);
    this.nav.setAttribute('role', 'group');
    this.nav.setAttribute('aria-label', 'Questions');
    this.previousStep.setAttribute('aria-label', 'Previous question');
    this.nextStep.setAttribute('aria-label', 'Next question');
    const after = el('span', 'plan-deck__glyph', '›');
    after.setAttribute('aria-hidden', 'true');
    this.nextStep.append(' ', after);
    this.previousStep.addEventListener('click', (event) => this.stepBy(-1, event));
    this.nextStep.addEventListener('click', (event) => this.stepBy(1, event));
    this.nav.append(this.previousStep, this.nextStep, this.dots);
    this.live.setAttribute('role', 'status');
    this.live.setAttribute('aria-live', 'polite');
    this.live.setAttribute('aria-atomic', 'true');
    const close = button('plan-deck__btn plan-deck__btn--quiet plan-deck__close', 'Close');
    close.addEventListener('click', () => this.options.onClose());
    const top = el('div', 'plan-deck__top');
    top.append(this.title, close, this.nav);
    this.host.append(top, this.stage, this.keys, this.live);
    this.host.addEventListener('pointerdown', () => this.touch(), true);
    this.stage.addEventListener('pointerdown', () => this.acted());
    this.stage.addEventListener('focusin', (event) => {
      if (event.target !== this.parts?.card) this.acted();
    });
    this.host.addEventListener('keydown', (event) => this.onTab(event), true);
    this.host.addEventListener('keydown', (event) => {
      // Held down, Enter would press a button again and again.
      if (event.key === 'Enter' && event.repeat && event.target instanceof HTMLButtonElement) event.preventDefault();
    }, true);
    this.host.addEventListener('keydown', (event) => this.onKey(event));
    root.append(this.host);
    this.paintKeys();
    this.render(false);
  }

  update(questions: readonly PlanQuestionJson[], hasFlow: boolean): void {
    if (this.destroyed) return;
    this.host.dataset['flow'] = String(hasFlow);
    this.hasFlow = hasFlow;
    const show = this.host.querySelector<HTMLButtonElement>('.plan-deck__show-flow');
    if (show !== null) show.hidden = !hasFlow;
    this.state = mergeQuestions(this.state, questions);
    if (this.animating) return; // the next card is drawn when the flight ends
    if (screenId(deckScreen(this.state)) === this.shownId) {
      this.paintTop();
      this.paint();
    } else {
      this.render(false);
    }
  }

  drafts(): Readonly<Record<string, CardDraft>> {
    return this.state.drafts;
  }

  notices(): Readonly<Record<string, CardNotice>> {
    return this.state.notices;
  }

  asked(question: PlanQuestionJson, text: string): void {
    // Closed: it is settled all the same, for the next sitting.
    this.state = askedBefore(this.state, question, text);
    if (this.destroyed) return;
    const screen = deckScreen(this.state);
    if (this.animating || screen.kind !== 'card' || screen.question.key !== question.key) return;
    const note = draftFor(this.state, screen.question).note;
    if (this.parts !== null && this.parts.box !== null && this.parts.box.value !== note) this.parts.box.value = note;
    this.paint();
    this.announce(this.state.notices[question.key]?.text ?? '');
  }

  sending(on: boolean): void {
    this.boardSends += on ? 1 : -1;
    if (this.destroyed || this.animating) return;
    this.paint();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.host.remove();
  }

  private touch(): void {
    this.touched = true;
    this.startedAt ??= Date.now();
  }

  private later(ms: number, run: () => void): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (!this.destroyed) run();
    }, ms);
    this.timers.add(timer);
  }

  private announce(text: string): void {
    this.live.textContent = text;
  }

  /** The keys line names only the keys this card has: M does nothing on a
   * fallback conflict card. */
  private paintKeys(): void {
    const screen = deckScreen(this.state);
    if (screen.kind === 'card' && isBoard(screen.question.card)) {
      this.keys.textContent = 'Keys: the board has its own controls · Escape closes the deck';
      return;
    }
    const noCall = screen.kind === 'card' && screen.question.card.kind === 'conflict' && screen.question.card.recommendedOption === null;
    const live = screen.kind === 'card' && screen.gone === null ? screen.question : null;
    const open = live !== null && live.card.kind === 'open';
    const lock = live !== null && this.enterWaits ? this.wayToLock(live)
      : open ? 'Ctrl or Cmd+Enter in your answer locks it in' : 'number keys choose · Enter locks it in';
    this.keys.textContent = `Keys: ${lock} · ${open ? `C asks ${PLANNER_NAME}` : 'C adds context or asks'}${noCall ? '' : ` · M leaves it to ${PLANNER_NAME}`}`;
  }

  /** How the keyboard locks a card in while Enter alone does not. */
  private wayToLock(question: PlanQuestionJson): string {
    return choicesOf(question.card).length > 0
      ? 'choose with a number key, then Enter locks it in'
      : 'Tab to your answer, then Ctrl or Cmd+Enter locks it in';
  }

  /** The owner did something on the card: Enter locks it in again. */
  private acted(): void {
    if (!this.enterWaits) return;
    this.enterWaits = false;
    this.paintKeys();
  }

  /** The owner moved on to another card; `event` is the press that did it.
   * A click made with the keyboard counts no presses (`detail` 0), so only
   * a pointer's leaves Enter as it is. */
  private movedBy(event: MouseEvent | null): void {
    this.enterWaits = event === null || event.detail === 0;
  }

  /** Keep Tab inside the deck: the page behind is inert, and focus lands
   * nowhere outside the dialog. */
  private onTab(event: KeyboardEvent): void {
    if (this.destroyed || event.key !== 'Tab' || isComposing(event)) return;
    const nodes = [...this.host.querySelectorAll<HTMLElement>('button, [href], input, select, textarea, summary, video[controls], [tabindex]:not([tabindex="-1"])')]
      .filter((node) => !node.hidden && node.closest('[hidden]') === null && node.closest('[inert]') === null
        && !node.hasAttribute('disabled') && node.getAttribute('tabindex') !== '-1');
    if (nodes.length === 0) {
      event.preventDefault();
      return;
    }
    const first = nodes[0]!;
    const last = nodes[nodes.length - 1]!;
    const active = document.activeElement;
    if (!(active instanceof HTMLElement) || !this.host.contains(active)) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
      return;
    }
    // A long proof scrolls, and Chromium stops on scrolling text by itself:
    // it goes on from there, with controls of the deck on both sides.
    if (!nodes.includes(active) && !active.matches('.plan-deck__proof-text')) {
      // The card itself, where a move puts the focus: on to its own first
      // control, or back to the last one before it.
      const beside = active === this.stage.querySelector('.plan-deck__card')
        ? event.shiftKey
          ? nodes.filter((node) => (active.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_PRECEDING) !== 0).at(-1)
          : nodes.find((node) => active.contains(node))
        : undefined;
      event.preventDefault();
      (beside ?? (event.shiftKey ? last : first)).focus();
      return;
    }
    if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    } else if (event.shiftKey && active === first) {
      event.preventDefault();
      last.focus();
    }
  }

  /** A card is being sent or is flying off: nothing else is taken. */
  private busy(): boolean {
    return this.animating || this.boardSends > 0 || this.state.busy !== null;
  }

  private blocked(): boolean {
    return this.destroyed || this.busy();
  }

  /* ---------------------------------------------------------------- */
  /* Drawing                                                           */
  /* ---------------------------------------------------------------- */

  /** Draw the screen again. `owned`: the owner's own action did this, so
   * focus goes to the new card; otherwise focus is only kept where it was. */
  private render(owned: boolean): void {
    this.paintTop();
    // A dot in focus keeps it while the page reads the cards again; the
    // owner's own move takes it to the new card.
    const active = document.activeElement;
    const hadFocus = active instanceof HTMLElement && this.host.contains(active) && (owned || !this.nav.contains(active));
    const screen = deckScreen(this.state);
    // A field the owner was typing in keeps the focus when the same card is
    // drawn again (reworded); a new card takes the focus itself.
    const sameCard = screen.kind === 'card' && this.parts?.card.dataset['key'] === screen.question.key;
    const field = hadFocus && sameCard ? active.dataset['deckField'] ?? null : null;
    this.shownId = screenId(screen);
    this.paintKeys();
    // More cards wait behind this one: their edges show under it.
    this.stage.classList.toggle('plan-deck__stage--stacked', screen.kind === 'card' && !screen.last);
    if (screen.kind === 'end') {
      this.parts = null;
      const card = this.endCard(screen.answers);
      this.stage.replaceChildren(card);
      if (hadFocus || (owned && this.touched)) card.focus({ preventScroll: true });
      if (owned) this.toTop();
      return;
    }
    const draft = draftFor(this.state, screen.question);
    this.boxOpen = draft.note !== '';
    const parts = this.questionCard(screen);
    this.parts = parts;
    this.stage.replaceChildren(parts.card);
    this.paint();
    const again = field === null ? null : parts.card.querySelector<HTMLElement>(`[data-deck-field="${field}"]`);
    if (again !== null && field === 'note') this.openBox();
    if (again !== null && again.closest('[hidden]') === null) again.focus({ preventScroll: true });
    else if (hadFocus || (owned && this.touched)) parts.card.focus({ preventScroll: true });
    if (owned) this.toTop();
  }

  /** A new card starts at its question: left scrolled down a tall board,
   * the deck comes back to its top. */
  private toTop(): void {
    if (this.host.getBoundingClientRect().top < 0) this.host.scrollIntoView?.({ block: 'start' });
  }

  private paintTop(): void {
    const waiting = deckOrder(this.state).length;
    this.title.textContent = waiting === 0
      ? `${this.options.planName} · no questions waiting`
      : `${this.options.planName} · ${PLANNER_NAME} has ${plural(waiting, 'question', 'questions')} for you`;
    const screen = deckScreen(this.state);
    const shownKey = screen.kind === 'card' ? screen.question.key : null;
    const places = deckPlaces(this.state);
    const active = document.activeElement;
    const hadFocus = active instanceof HTMLElement && this.nav.contains(active);
    for (const [key, dot] of this.dotOf) {
      if (places.some((place) => place.key === key)) continue;
      dot.remove();
      this.dotOf.delete(key);
    }
    places.forEach((place, index) => {
      const dot = this.dotFor(place.key);
      const now = place.key === shownKey;
      dot.className = `plan-deck__dot plan-deck__dot--${place.status === 'answered' ? 'done' : place.status}${now ? ' plan-deck__dot--now' : ''}`;
      dot.setAttribute('aria-label', placeName(place, index + 1, places.length));
      if (now) dot.setAttribute('aria-current', 'step');
      else dot.removeAttribute('aria-current');
      // The tick says answered without the color.
      dot.firstElementChild!.textContent = place.status === 'answered' ? '✓' : '';
      // Moved only when its place changed: a moved node loses the focus.
      if (this.dots.children[index] !== dot) this.dots.insertBefore(dot, this.dots.children[index] ?? null);
    });
    const at = places.findIndex((place) => place.key === shownKey);
    this.nav.hidden = places.length < 2;
    // The end screen lists the answers itself; its dots still open them.
    this.previousStep.hidden = this.nextStep.hidden = at < 0;
    this.previousStep.disabled = at <= 0;
    this.nextStep.disabled = at < 0 || at === places.length - 1;
    this.paintBusy();
    if (!hadFocus) return;
    // A dot moved to its new place keeps the focus; one that went, or a
    // step at its end, hands it to the card.
    const kept = this.nav.contains(active) && active.closest('[hidden]') === null && !active.hasAttribute('disabled');
    if (kept) active.focus({ preventScroll: true });
    else this.stage.querySelector<HTMLElement>('.plan-deck__card')?.focus({ preventScroll: true });
  }

  private dotFor(key: string): HTMLButtonElement {
    const known = this.dotOf.get(key);
    if (known !== undefined) return known;
    const dot = el('button', 'plan-deck__dot');
    dot.type = 'button';
    const mark = el('span', 'plan-deck__dot-mark');
    mark.setAttribute('aria-hidden', 'true');
    dot.append(mark);
    dot.addEventListener('click', (event) => this.jump(key, event));
    this.dotOf.set(key, dot);
    return dot;
  }

  private paintBusy(): void {
    const busy = String(this.busy());
    for (const control of [this.previousStep, this.nextStep, ...this.dotOf.values()]) control.setAttribute('aria-disabled', busy);
  }

  private questionCard(screen: Extract<DeckScreen, { kind: 'card' }>): CardParts {
    const { question, gone, mode } = screen;
    const { card: content } = question;
    const id = `plan-deck-${this.uid}-${question.key}`;
    const card = el('article', screen.last ? 'plan-deck__card plan-deck__card--last' : 'plan-deck__card');
    card.tabIndex = -1;
    card.dataset['key'] = question.key;
    card.setAttribute('aria-labelledby', `${id}-place ${id}-q`);
    const described: string[] = [`${id}-context`];

    const head = el('div', 'plan-deck__head');
    const place = el('span', 'lbl', `Question ${screen.position} of ${screen.total}${mode === 'change' ? ' · Changing your answer' : mode === 'read' ? ' · Answered' : ''}`);
    place.id = `${id}-place`;
    head.append(place);
    if (content.tag !== null && content.tag !== '') head.append(el('span', 'pp-chip plan-deck__tag', content.tag));
    const heading = el('h3', 'plan-deck__question', content.question);
    heading.id = `${id}-q`;
    const context = el('p', 'plan-deck__context', content.context);
    context.id = `${id}-context`;
    card.append(head, heading, context);
    const notice = el('p', 'plan-deck__notice');
    notice.id = `${id}-notice`;
    // A decision board replaces the generic options tiles and note box with
    // the native board (#745); its own Ask and Approve controls sit inside.
    // The deck's head, question and context stay above it once (the board is
    // mounted embedded, without its own duplicate head).
    if (isBoard(content) && this.options.board !== undefined) {
      card.classList.add('plan-deck__card--board');
      const boardActions: HTMLButtonElement[] = [];
      if (gone !== null) {
        const says = gone.kind === 'withdrawn'
          ? `${PLANNER_NAME} took this card back, so there is nothing to answer here.`
          : gone.by === 'planner'
            ? `${PLANNER_NAME} recorded your answer from the conversation: ${gone.says}.`
            : `You chose: ${gone.says}.`;
        const line = el('p', 'plan-deck__gone', says);
        line.id = `${id}-gone`;
        described.push(line.id);
        card.append(line);
        const nextCard = button('plan-deck__btn', 'Next card');
        nextCard.addEventListener('click', (event) => this.next(event));
        boardActions.push(nextCard);
      } else if (mode === 'read') {
        // Read only: on to the card left, or back to the end screen.
        const waits = deckOrder(this.state).length > 0;
        if (waits || this.state.answeredHere.length > 0) {
          const on = button('plan-deck__btn', waits ? 'Next card' : 'Back to your answers');
          on.addEventListener('click', (event) => this.keepAnswer(event));
          boardActions.push(on);
        }
      } else if (!(this.options.readOnly?.() ?? false)) {
        const park = button('plan-deck__btn plan-deck__btn--quiet', 'Park it');
        park.addEventListener('click', (event) => void this.park(event));
        boardActions.push(park);
      }
      const host = el('div', 'plan-deck__board');
      this.options.board(host, question);
      card.append(host, notice);
      if (boardActions.length > 0) {
        const row = el('div', 'plan-deck__acts');
        row.append(...boardActions);
        card.append(row);
      }
      card.setAttribute('aria-describedby', described.join(' '));
      return {
        card, tiles: new Map(), words: null, wordsWrap: null, notice, describedBy: described.join(' '),
        talk: null, box: null, toggle: null, isNote: false, actions: boardActions,
      };
    }
    const figure = this.options.figure;
    if (figure !== undefined && content.pictures !== undefined && content.pictures.length > 0) {
      card.append(figure(`card:${question.key}`, content.pictures, content.question));
    }

    const tiles = new Map<string, HTMLButtonElement>();
    let words: HTMLInputElement | HTMLTextAreaElement | null = null;
    let wordsWrap: HTMLElement | null = null;
    const actions: HTMLButtonElement[] = [];

    if (gone !== null) {
      const says = gone.kind === 'withdrawn'
        ? `${PLANNER_NAME} took this card back, so there is nothing to answer here.`
        : gone.by === 'planner'
          ? `${PLANNER_NAME} recorded your answer from the conversation: ${gone.says}.`
          : `This card was answered somewhere else: ${gone.says}.`;
      const line = el('p', 'plan-deck__gone', says);
      line.id = `${id}-gone`;
      described.push(line.id);
      card.append(line);
      const next = button('plan-deck__btn', 'Next card');
      next.addEventListener('click', (event) => this.next(event));
      actions.push(next);
    } else {
      if (content.kind === 'options') {
        if (content.recommendation !== null && content.recommendation !== '') card.append(this.recommends(content.recommendation));
        // With pictures the picture is the choice: each option's tile holds
        // its picture, side by side, so the owner compares them and picks one.
        const tile = this.options.tile;
        const pictured = tile !== undefined && content.options.some((option) => option.pictures !== undefined && option.pictures.length > 0);
        card.append(this.tileGroup(heading.id, tiles, content.options.map((option, index) => ({
          choice: option.id,
          label: option.label,
          detail: option.consequence,
          pick: option.id === content.recommendedOption,
          number: index + 1,
          ...(pictured && option.pictures !== undefined && option.pictures.length > 0
            ? { picture: tile(`option:${question.key}:${option.id}`, option.pictures, option.label) }
            : {}),
        })), pictured));
      } else if (content.kind === 'conflict') {
        const conflict = content.conflict;
        if (conflict !== undefined) {
          if (conflict.turnedOut !== null && conflict.turnedOut !== '') {
            const says = el('div', 'plan-deck__says');
            says.id = `${id}-says`;
            says.append(el('b', '', 'What is so: '), conflict.turnedOut);
            described.push(says.id);
            card.append(says);
          }
          const plan = el('blockquote', 'plan-deck__plan-says');
          plan.id = `${id}-plan`;
          plan.append(el('b', '', `The plan says: `), el('span', '', conflict.planSays));
          described.push(plan.id);
          card.append(plan);
          const links = this.options.partLinks?.(conflict.part) ?? [];
          if (links.length > 0) {
            const row = el('div', 'plan-deck__part-links');
            for (const link of links) {
              const go = button('plan-deck__part-link', link.label);
              go.addEventListener('click', () => link.open());
              row.append(go);
            }
            card.append(row);
          }
          const ifNothing = el('p', 'plan-deck__if-nothing', `If nothing changes: ${conflict.ifNothing}`);
          ifNothing.id = `${id}-if`;
          described.push(ifNothing.id);
          card.append(ifNothing);
        }
        if (content.recommendation !== null && content.recommendation !== '') {
          const rec = this.recommends(content.recommendation);
          rec.id = `${id}-rec`;
          described.push(rec.id);
          card.append(rec);
        }
        const tile = this.options.tile;
        const pictured = tile !== undefined && content.options.some((option) => option.pictures !== undefined && option.pictures.length > 0);
        const optionById = new Map(content.options.map((option) => [option.id, option]));
        card.append(this.tileGroup(heading.id, tiles, choicesOf(content).map((choice, index) => {
          if (choice === 'change') {
            return { choice, label: 'Change the plan', detail: 'Say how the plan should change, in your own words.', pick: false, number: index + 1, glyph: '✍️' };
          }
          const option = optionById.get(choice)!;
          return {
            choice: option.id, label: option.label, detail: option.consequence,
            pick: option.id === content.recommendedOption, number: index + 1,
            ...(pictured && option.pictures !== undefined && option.pictures.length > 0
              ? { picture: tile(`option:${question.key}:${option.id}`, option.pictures, option.label) }
              : {}),
          };
        }), pictured));
        if (conflict?.proof !== undefined) {
          const proof = el('details', 'plan-deck__proof');
          const summary = el('summary', '', conflict.proof.by === 'minion' ? `From ${conflict.proof.title}'s minion` : `From Gru, for ${conflict.proof.title}`);
          const text = el('pre', 'plan-deck__proof-text', conflict.proof.text);
          proof.append(summary, text);
          card.append(proof);
        }
        wordsWrap = el('div', 'plan-deck__words');
        const label = el('label', 'lbl', 'How should the plan change?');
        const area = el('textarea', 'plan-deck__field');
        area.id = `${id}-words`;
        label.htmlFor = area.id;
        area.rows = 2;
        area.maxLength = PLAN_ANSWER_TEXT_MAX_CHARS;
        area.placeholder = 'In your own words';
        wordsWrap.append(label, area);
        card.append(wordsWrap);
        words = area;
      } else if (content.kind === 'keep') {
        const assumed = el('div', 'plan-deck__says');
        assumed.append(el('b', '', `${PLANNER_NAME} assumed: `), content.keep ?? '');
        if (content.recommendation !== null && content.recommendation !== '') assumed.append(el('span', 'plan-deck__why', content.recommendation));
        card.append(assumed, this.tileGroup(heading.id, tiles, [
          { choice: 'keep', label: 'Keep it', detail: content.keep ?? '', pick: false, number: 1, glyph: '👍' },
          { choice: 'change', label: 'Change it', detail: 'Say what instead, in your own words.', pick: false, number: 2, glyph: '✋' },
        ]));
        wordsWrap = el('div', 'plan-deck__words');
        const label = el('label', 'lbl', 'What instead?');
        const input = el('input', 'plan-deck__field');
        input.type = 'text';
        input.id = `${id}-words`;
        label.htmlFor = input.id;
        input.maxLength = PLAN_ANSWER_TEXT_MAX_CHARS;
        input.placeholder = 'In your own words';
        wordsWrap.append(label, input);
        card.append(wordsWrap);
        words = input;
      } else {
        if (content.recommendation !== null && content.recommendation !== '') card.append(this.recommends(content.recommendation));
        const wrap = el('div', 'plan-deck__words');
        const label = el('label', 'lbl', 'Your answer');
        const area = el('textarea', 'plan-deck__field');
        area.id = `${id}-words`;
        label.htmlFor = area.id;
        area.rows = 3;
        area.maxLength = PLAN_ANSWER_TEXT_MAX_CHARS;
        area.placeholder = 'In your own words. One line is enough.';
        wrap.append(label, area);
        card.append(wrap);
        words = area;
      }
      if (words !== null) {
        const field = words;
        field.dataset['deckField'] = 'words';
        field.value = draftFor(this.state, question).words;
        field.addEventListener('input', () => {
          this.state = setWords(this.state, field.value);
          this.paintNotice();
        });
      }
      const lock = button('plan-deck__btn plan-deck__btn--lock', 'Lock it in');
      lock.addEventListener('click', () => void this.lock());
      actions.push(lock);
      if (content.kind !== 'conflict' || content.recommendedOption !== null) {
        const call = button('plan-deck__btn plan-deck__btn--quiet', `Your call, ${PLANNER_NAME}`);
        call.addEventListener('click', () => void this.yourCall());
        actions.push(call);
      }
      if (mode === 'change') {
        const keep = button('plan-deck__btn plan-deck__btn--quiet', 'Keep my answer');
        keep.addEventListener('click', (event) => this.keepAnswer(event));
        actions.push(keep);
      } else {
        const park = button('plan-deck__btn plan-deck__btn--quiet', 'Park it');
        park.addEventListener('click', (event) => void this.park(event));
        actions.push(park);
        if (this.options.onResearch !== undefined) {
          const research = button('plan-deck__btn plan-deck__btn--quiet plan-deck__research', 'Research this');
          research.addEventListener('click', () => {
            if (this.blocked()) return;
            this.options.onResearch?.(question);
          });
          actions.push(research);
        }
      }
    }

    card.append(notice);
    const isNote = gone === null && boxIsNote(content);
    const talk = this.talkBox(id, isNote, draftFor(this.state, question).note);
    const toggle = button('plan-deck__btn plan-deck__btn--quiet plan-deck__toggle', isNote ? 'Add context or ask' : `Ask ${PLANNER_NAME}`, '💬');
    toggle.setAttribute('aria-controls', talk.wrap.id);
    toggle.addEventListener('click', () => {
      if (this.boxOpen) {
        this.boxOpen = false;
        this.paint();
      } else {
        this.openBox();
        talk.box.focus();
      }
    });
    actions.push(toggle);
    const row = el('div', 'plan-deck__acts');
    row.append(...actions);
    // The actions stay put when the talk box opens: it grows under them.
    card.append(row, talk.wrap);
    const describedBy = described.join(' ');
    card.setAttribute('aria-describedby', describedBy);
    return { card, tiles, words, wordsWrap, notice, describedBy, talk: talk.wrap, box: talk.box, toggle, isNote, actions: [...actions, talk.ask] };
  }

  private recommends(text: string): HTMLElement {
    const says = el('div', 'plan-deck__says');
    says.append(el('b', '', `${PLANNER_NAME} recommends: `), text);
    return says;
  }

  private tileGroup(
    labelledBy: string,
    tiles: Map<string, HTMLButtonElement>,
    entries: readonly { readonly choice: string; readonly label: string; readonly detail: string; readonly pick: boolean; readonly number: number; readonly glyph?: string; readonly picture?: PictureTile }[],
    pictured = false,
  ): HTMLElement {
    const group = el('div', pictured ? 'plan-deck__tiles plan-deck__tiles--pictures' : 'plan-deck__tiles');
    group.setAttribute('role', 'radiogroup');
    group.setAttribute('aria-labelledby', labelledBy);
    if (pictured) group.dataset['count'] = String(entries.length);
    for (const entry of entries) {
      const tile = el('button', pictured ? 'plan-deck__tile plan-deck__tile--pic' : 'plan-deck__tile');
      tile.type = 'button';
      tile.setAttribute('role', 'radio');
      tile.dataset['choice'] = entry.choice;
      const name = el('b', 'plan-deck__tile-name');
      if (entry.glyph !== undefined) {
        const glyph = el('span', 'plan-deck__glyph', `${entry.glyph} `);
        glyph.setAttribute('aria-hidden', 'true');
        name.append(glyph);
      }
      name.append(entry.label);
      if (entry.pick) {
        const pick = el('span', 'plan-deck__pick');
        pick.append(el('span', 'plan-deck__pick-who', `${PLANNER_NAME}'s `), 'pick');
        name.append(' ', pick);
      }
      tile.append(name);
      if (entry.detail !== '') tile.append(el('span', 'plan-deck__cons', entry.detail));
      const key = el('span', 'plan-deck__key', String(entry.number));
      key.setAttribute('aria-hidden', 'true');
      tile.append(key);
      tile.addEventListener('click', () => this.pick(entry.choice, true));
      tiles.set(entry.choice, tile);
      if (!pictured) {
        group.append(tile);
        continue;
      }
      // The picture inside the option's own button, so a tap anywhere on it
      // picks; Larger beside it. An option without a picture is the same
      // tile without one.
      const holder = el('div', 'plan-deck__ptile');
      holder.dataset['choice'] = entry.choice;
      holder.append(tile);
      if (entry.picture !== undefined) {
        tile.insertBefore(entry.picture.picture, key);
        tile.setAttribute('aria-describedby', entry.picture.describedBy);
        holder.append(entry.picture.larger);
      }
      group.append(holder);
    }
    return group;
  }

  private talkBox(id: string, isNote: boolean, note: string): { readonly wrap: HTMLElement; readonly box: HTMLTextAreaElement; readonly ask: HTMLButtonElement } {
    const wrap = el('div', 'plan-deck__talk');
    wrap.id = `${id}-talk`;
    const label = el('label', 'lbl', isNote ? 'Your words on this one' : `A question for ${PLANNER_NAME}`);
    const box = el('textarea', 'plan-deck__field plan-deck__box');
    box.id = `${id}-box`;
    label.htmlFor = box.id;
    box.rows = 2;
    box.maxLength = isNote ? PLAN_NOTE_MAX_CHARS : PLAN_MESSAGE_MAX_CHARS;
    box.placeholder = isNote ? 'e.g. only if it stays under €5 a month · or a question for ' + PLANNER_NAME : `Ask ${PLANNER_NAME} about this one`;
    box.dataset['deckField'] = 'note';
    box.value = note;
    box.addEventListener('input', () => {
      this.state = setNote(this.state, box.value);
      this.paintToggle();
      this.paintNotice();
    });
    const row = el('div', 'plan-deck__say-row');
    const hint = el('span', 'plan-deck__hint', isNote
      ? 'Lock it in and these words go with your answer as a note.'
      : `${PLANNER_NAME} answers in the conversation; this card stays as it is.`);
    const ask = button('plan-deck__btn plan-deck__btn--quiet', isNote ? `Ask ${PLANNER_NAME} first` : `Ask ${PLANNER_NAME}`);
    ask.addEventListener('click', () => void this.ask());
    row.append(hint, ask);
    wrap.append(label, box, row);
    if (isNote) {
      // Who reads the note, and where it never goes.
      const who = el('p', 'plan-deck__note-who', NOTE_READERS);
      who.id = `${id}-note-who`;
      box.setAttribute('aria-describedby', who.id);
      wrap.append(who);
    }
    return { wrap, box, ask };
  }

  private endCard(answers: readonly SittingAnswer[]): HTMLElement {
    const id = `plan-deck-${this.uid}-end`;
    const card = el('article', 'plan-deck__card plan-deck__card--last plan-deck__card--end');
    card.tabIndex = -1;
    card.setAttribute('aria-labelledby', `${id}-title`);
    const count = answers.length;
    if (this.cleared?.count !== count) {
      this.cleared = { count, seconds: this.startedAt === null ? null : Math.max(1, Math.round((Date.now() - this.startedAt) / 1000)) };
    }
    const seconds = this.cleared.seconds;
    const title = el('h3', 'plan-deck__question', count === 0
      ? `No questions from ${PLANNER_NAME} right now`
      : `${plural(count, 'answer', 'answers')}${seconds === null ? '' : ` in ${plural(seconds, 'second', 'seconds')}`}`);
    title.id = `${id}-title`;
    card.append(
      el('span', 'lbl', count === 0 ? 'Nothing waiting' : 'Deck cleared'),
      title,
      el('p', 'plan-deck__context', count === 0
        ? `${PLANNER_NAME} puts a card here when she needs you to decide something.`
        : `${PLANNER_NAME} picks these up on her own. Change any of them whenever you like.`),
    );
    const list = el('ul', 'plan-deck__summary');
    answers.forEach((entry, index) => {
      const row = el('li', 'plan-deck__sum-row');
      row.style.setProperty('--plan-deck-delay', `${index * 70}ms`);
      const words = el('div', 'plan-deck__sum-words');
      words.append(el('b', '', entry.question.card.question), el('span', 'plan-deck__sum-answer', describeAnswer(entry.question.card, entry.answer)));
      if (entry.note !== null) words.append(el('span', 'plan-deck__note-line', `Your note: ${entry.note}`));
      const change = button('plan-deck__btn plan-deck__btn--quiet', 'Change');
      change.setAttribute('aria-label', `Change your answer to: ${entry.question.card.question}`);
      change.addEventListener('click', (event) => this.change(entry.key, event));
      row.append(words, change);
      list.append(row);
    });
    if (count > 0) card.append(list);
    const done = button('plan-deck__btn plan-deck__done', 'Done');
    done.addEventListener('click', () => this.options.onClose());
    // The one diagram: the deck closes onto "How it works" in the Blueprint.
    const show = button('plan-deck__btn plan-deck__show-flow', `See how ${this.options.planName} works`);
    const arrow = el('span', 'plan-deck__glyph', '→');
    arrow.setAttribute('aria-hidden', 'true');
    show.append(' ', arrow);
    show.hidden = !this.hasFlow;
    show.addEventListener('click', () => this.options.onShowFlow());
    const row = el('div', 'plan-deck__acts');
    row.append(done, show);
    card.append(row);
    return card;
  }

  private burst(): void {
    if (reducedMotion()) return;
    const burst = el('div', 'plan-deck__burst');
    burst.setAttribute('aria-hidden', 'true');
    const tones = ['work', 'done', 'rev', 'alert', 'perkins'];
    for (let index = 0; index < BURST_PIECES; index += 1) {
      const angle = (index / BURST_PIECES) * Math.PI * 2;
      const distance = 140 + (index % 4) * 60;
      const piece = el('i', `plan-deck__confetti plan-deck__confetti--${tones[index % tones.length] ?? 'work'}`);
      piece.style.setProperty('--dx', `${Math.round(Math.cos(angle) * distance)}px`);
      piece.style.setProperty('--dy', `${Math.round(Math.sin(angle) * distance - 40)}px`);
      piece.style.setProperty('--r', `${(index * 97) % 720 - 360}deg`);
      burst.append(piece);
    }
    this.stage.append(burst);
    this.later(BURST_MS, () => burst.remove());
  }

  /** Bring the card on screen up to date without drawing it again, so a
   * field being typed in keeps its caret. */
  private paint(): void {
    this.paintBusy();
    const parts = this.parts;
    const screen = deckScreen(this.state);
    if (parts === null || screen.kind !== 'card') return;
    const draft = draftFor(this.state, screen.question);
    const selected = selectedChoice(screen.question, draft);
    for (const [choice, tile] of parts.tiles) {
      const on = choice === selected;
      tile.classList.toggle('plan-deck__tile--on', on);
      tile.setAttribute('aria-checked', String(on));
      tile.tabIndex = on ? 0 : -1;
    }
    if (parts.wordsWrap !== null) parts.wordsWrap.hidden = selected !== 'change';
    const busy = this.busy();
    parts.card.setAttribute('aria-busy', String(busy));
    for (const action of [...parts.actions, ...parts.tiles.values()]) action.setAttribute('aria-disabled', String(busy));
    this.paintNotice();
    this.paintToggle();
  }

  private paintNotice(): void {
    const parts = this.parts;
    const screen = deckScreen(this.state);
    if (parts === null || screen.kind !== 'card') return;
    const notice = this.state.notices[screen.question.key];
    parts.notice.hidden = notice === undefined;
    parts.notice.textContent = notice?.text ?? '';
    parts.notice.className = notice === undefined ? 'plan-deck__notice' : `plan-deck__notice plan-deck__notice--${notice.tone}`;
    // A card that comes up with a line on it (Margo changed it, an answer
    // was not saved) says it with the rest as the focus lands on it.
    parts.card.setAttribute('aria-describedby', notice === undefined ? parts.describedBy : `${parts.describedBy} ${parts.notice.id}`);
  }

  private paintToggle(): void {
    const parts = this.parts;
    if (parts === null || parts.talk === null || parts.toggle === null || parts.box === null) return;
    parts.talk.hidden = !this.boxOpen;
    parts.toggle.setAttribute('aria-expanded', String(this.boxOpen));
    const noted = parts.box.value.trim() !== '';
    const closed = parts.isNote ? (noted ? 'Note added' : 'Add context or ask') : `Ask ${PLANNER_NAME}`;
    setLabel(parts.toggle, this.boxOpen ? 'Hide the box' : closed, '💬');
  }

  private openBox(): void {
    this.boxOpen = true;
    this.paintToggle();
  }

  /* ---------------------------------------------------------------- */
  /* The owner's actions                                               */
  /* ---------------------------------------------------------------- */

  private pick(choice: string, focusWords: boolean): void {
    if (this.blocked()) return;
    this.state = choose(this.state, choice);
    this.paint();
    if (choice === 'change' && focusWords) this.parts?.words?.focus();
  }

  private onKey(event: KeyboardEvent): void {
    // A key that confirms or cancels an input method's composition is the
    // input method's, never the deck's (Enter would send half a word).
    if (this.destroyed || isComposing(event)) return;
    this.touch();
    const target = event.target instanceof HTMLElement ? event.target : null;
    if (target === null) return;
    // A mounted decision board owns its keys (radios, note, Ask, Approve).
    if (target.closest('.plan-deck__board') !== null) return;
    // Any key on the card but Enter, Space (it presses Next too) and the
    // modifiers is the owner at work on it.
    if (this.stage.contains(target) && !event.metaKey && !event.ctrlKey && !event.altKey
      && !['Enter', ' ', 'Shift', 'Control', 'Alt', 'Meta', 'CapsLock'].includes(event.key)) this.acted();
    const screen = deckScreen(this.state);
    // On a board card the deck's shortcuts are off even when the focus starts
    // on the card itself: Enter or a number key must never answer a board
    // without the one-approval hand-over (#745).
    if (screen.kind === 'card' && isBoard(screen.question.card)) return;
    if (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement) {
      if (event.key !== 'Enter' || event.shiftKey || event.altKey) return;
      const withMod = event.metaKey || event.ctrlKey;
      const singleLine = target instanceof HTMLInputElement;
      if (!withMod && !singleLine) return;
      event.preventDefault();
      if (event.repeat) return;
      const askOnly = target.dataset['deckField'] === 'note' && this.parts?.isNote === false;
      void (askOnly ? this.ask() : this.lock());
      return;
    }
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (target.getAttribute('role') === 'radio' && ['ArrowDown', 'ArrowRight', 'ArrowUp', 'ArrowLeft'].includes(event.key)) {
      event.preventDefault();
      this.step(event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1 : -1);
      return;
    }
    if (event.key === 'Enter' && target instanceof HTMLButtonElement && target.getAttribute('role') !== 'radio') return;
    const command = this.animating ? null : deckKeyCommand(this.state, event.key);
    if (command === null) return;
    event.preventDefault();
    // A key held down is one press: it never goes on to answer more cards.
    if (event.repeat) return;
    if (command.kind === 'lock' && this.enterWaits && screen.kind === 'card') {
      const way = this.wayToLock(screen.question);
      this.announce(`Not locked in. ${way.charAt(0).toUpperCase()}${way.slice(1)}.`);
      return;
    }
    this.run(command, target.getAttribute('role') === 'radio');
  }

  private run(command: DeckCommand, onTile: boolean): void {
    switch (command.kind) {
      case 'choose': {
        const screen = deckScreen(this.state);
        if (screen.kind !== 'card') return;
        const before = selectedChoice(screen.question, draftFor(this.state, screen.question));
        this.state = chooseNumber(this.state, command.number);
        this.paint();
        const after = selectedChoice(screen.question, draftFor(this.state, screen.question));
        if (after === 'change' && before !== 'change') this.parts?.words?.focus();
        else if (onTile && after !== null) this.parts?.tiles.get(after)?.focus();
        return;
      }
      case 'lock':
        void this.lock();
        return;
      case 'box':
        this.openBox();
        this.parts?.box?.focus();
        return;
      case 'your-call':
        void this.yourCall();
        return;
      case 'next':
        this.next(null);
        return;
    }
  }

  /** Arrow keys move the choice within the card's tiles, round the ends. */
  private step(by: number): void {
    const screen = deckScreen(this.state);
    if (screen.kind !== 'card' || this.blocked()) return;
    const choices = choicesOf(screen.question.card);
    const at = choices.indexOf(selectedChoice(screen.question, draftFor(this.state, screen.question)) ?? '');
    const next = choices[(at + by + choices.length) % choices.length];
    if (next === undefined) return;
    this.state = choose(this.state, next);
    this.paint();
    this.parts?.tiles.get(next)?.focus();
  }

  private shownQuestion(): PlanQuestionJson | null {
    const screen = deckScreen(this.state);
    return screen.kind === 'card' && screen.gone === null ? screen.question : null;
  }

  private async lock(): Promise<void> {
    if (this.blocked() || this.shownQuestion() === null) return;
    const pending = pendingAnswer(this.state);
    if (!pending.ok) {
      this.state = withProblem(this.state, pending.problem);
      this.paint();
      this.announce(pending.problem);
      this.parts?.words?.focus();
      return;
    }
    await this.send(pending.answer, pending.note);
  }

  private async yourCall(): Promise<void> {
    if (this.blocked() || this.shownQuestion() === null) return;
    const pending = yourCallAnswer(this.state);
    if (pending.ok) await this.send(pending.answer, pending.note);
  }

  private async send(answer: PlanAnswerJson, note: string | null): Promise<void> {
    const question = this.shownQuestion();
    if (question === null) return;
    this.state = beginAction(this.state, question.key, 'answer');
    this.paint();
    try {
      await this.options.onAnswer(question, answer, note);
    } catch (error) {
      this.refused(question, 'answer', error);
      return;
    }
    // A deck closed meanwhile still settles what it sent, unseen: the next
    // sitting starts from it.
    this.state = answerSaved(this.state, question, answer, note);
    if (this.destroyed) return;
    const stamp = stampFor(question.card, answer);
    this.fly(stamp, `${stamp.text}: ${describeAnswer(question.card, answer)}`);
  }

  private async park(event: MouseEvent): Promise<void> {
    const question = this.shownQuestion();
    if (this.blocked() || question === null) return;
    this.state = beginAction(this.state, question.key, 'park');
    this.paint();
    try {
      await this.options.onPark(question);
    } catch (error) {
      this.refused(question, 'park', error);
      return;
    }
    this.state = parkSaved(this.state, question);
    if (this.destroyed) return;
    this.movedBy(event);
    this.fly(stampFor(question.card, 'park'), `Parked: ${question.card.question} It comes back at the end of the deck.`);
  }

  private async ask(): Promise<void> {
    const screen = deckScreen(this.state);
    if (this.blocked() || screen.kind !== 'card') return;
    const { question } = screen;
    const text = draftFor(this.state, question).note.trim();
    if (text === '') {
      const problem = `Type your question for ${PLANNER_NAME} in the box first.`;
      this.state = withProblem(this.state, problem);
      this.openBox();
      this.paint();
      this.announce(problem);
      this.parts?.box?.focus();
      return;
    }
    this.state = beginAction(this.state, question.key, 'ask');
    this.paint();
    try {
      await this.options.onAsk(question, text);
    } catch (error) {
      this.refused(question, 'ask', error);
      return;
    }
    // Closed meanwhile: the words went to her, so they leave the box all the same.
    this.state = askSent(this.state, question, text);
    if (this.destroyed) return;
    if (this.parts !== null && this.parts.box !== null) this.parts.box.value = '';
    this.paint();
    this.announce(this.state.notices[question.key]?.text ?? '');
  }

  private refused(question: PlanQuestionJson, action: 'answer' | 'park' | 'ask', error: unknown): void {
    // Closed meanwhile: the line waits for the next sitting.
    this.state = actionRefused(this.state, question, action, error);
    if (this.destroyed) return;
    if (screenId(deckScreen(this.state)) === this.shownId) this.paint();
    else this.render(false);
    this.announce(this.state.notices[question.key]?.text ?? '');
  }

  /** Stamp the card, let it fly off, then bring up the next screen. */
  private fly(stamp: Stamp, announcement: string): void {
    this.announce(announcement);
    const card = this.parts?.card;
    if (card === undefined || reducedMotion()) {
      this.render(true);
      return;
    }
    // The state has moved on to the next card: the leaving one is no longer
    // painted from it, only taken out of reach while it flies.
    this.animating = true;
    card.setAttribute('aria-busy', 'true');
    card.setAttribute('inert', '');
    const mark = el('div', `plan-deck__stamp plan-deck__stamp--${stamp.tone}`, stamp.text);
    mark.setAttribute('aria-hidden', 'true');
    card.append(mark);
    card.classList.add('plan-deck__card--thud');
    this.later(DECK_STAMP_MS, () => {
      card.classList.add(`plan-deck__card--fly-${stamp.fly}`);
      this.later(DECK_FLY_MS, () => {
        this.animating = false;
        this.render(true);
        if (deckScreen(this.state).kind === 'end') this.burst();
      });
    });
  }

  private next(event: MouseEvent | null): void {
    if (this.blocked()) return;
    this.movedBy(event);
    this.state = skipGone(this.state);
    this.render(true);
  }

  private change(key: string, event: MouseEvent): void {
    if (this.blocked()) return;
    this.movedBy(event);
    this.state = startChange(this.state, key);
    this.render(true);
  }

  /** Show another question: the owner's own move, so the focus goes to its
   * card however the press came (a screen reader's click points nowhere). */
  private jump(key: string, event: MouseEvent): void {
    if (this.blocked()) return;
    this.movedBy(event);
    this.touch();
    this.state = jumpTo(this.state, key);
    this.render(true);
  }

  /** Previous and Next, through the dots' own list; no way round the ends. */
  private stepBy(by: -1 | 1, event: MouseEvent): void {
    const screen = deckScreen(this.state);
    if (screen.kind !== 'card') return;
    const target = deckPlaces(this.state)[screen.position - 1 + by];
    if (target !== undefined) this.jump(target.key, event);
  }

  private keepAnswer(event: MouseEvent): void {
    if (this.blocked()) return;
    this.movedBy(event);
    this.state = cancelChange(this.state);
    this.render(true);
  }
}

/** Put the question deck for one plan into `root`. */
export function mountPlanDeck(root: HTMLElement, options: PlanDeckOptions): PlanDeckHandle {
  const deck = new PlanDeck(root, options);
  return {
    update: (questions, hasFlow) => deck.update(questions, hasFlow),
    drafts: () => deck.drafts(),
    notices: () => deck.notices(),
    asked: (question, text) => deck.asked(question, text),
    sending: (on) => deck.sending(on),
    destroy: () => deck.destroy(),
  };
}
