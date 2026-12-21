/**
 * FOR YOU on PLAN (owner ruling 2026-12-19, option A): the band BUILD has,
 * for the plan shown, where BUILD has it (owner 2026-12-20): from 1100px at
 * the head of the right column beside Margo's pane, over the Blueprint;
 * under 1100px above the room (the page moves it: plan-room.ts).
 *
 *   - Its head: the FOR YOU pill (coral with a pulsing dot while a question
 *     waits, green when only a ready step does), the headline "2 things
 *     wait on you in Pantry Pal", and a link to the rest of BUILD's band.
 *   - One row per thing that waits in this plan, BUILD's rows filtered to
 *     it (lib/plan-for-you.ts): its kind, the sentence in words, its age
 *     and its one button.
 *   - The answer opens under its row at the band's width: the
 *     decision board (the component BUILD uses), the build plan's waves
 *     lent by the Blueprint; question cards go through the deck. On a
 *     phone a board opens in the deck, full screen, one option at a time.
 *   - After an answer here the row is yellow with what happens next until
 *     GC has taken it on. Nothing waiting is one dashed line.
 *
 * The band holds no rule of what waits: the page hands it BUILD's rows.
 */

import '../styles/plan-for-you.css';

import { planNameInText } from '../lib/plan-stage.js';
import {
  answerStays,
  bandAge,
  bandLine,
  buildMoreWords,
  deckAnswerWords,
  countAnnouncement,
  forYouHeadline,
  type AnswerFacts,
  type BandAnswer,
  type BandKind,
  type BandLine,
} from '../lib/plan-for-you.js';
import { liveOwnerRows, ownerHiddenWords, ownerWindow, type OwnerPlanRow, type OwnerPrRow } from '../lib/owner-band.js';
import { el } from './dom.js';

/** Under this width a board opens in the deck, full screen (plan-board.css
 * shows one option at a time there). */
const PHONE = '(max-width: 640px)';
/** Ages are said again this often while a row shows one. */
const AGE_EVERY_MS = 30_000;

export interface PlanForYouHooks {
  /** The deck over the page, at this card or at the first that waits. */
  openDeck(cardKey: string | null): void;
  /** Mount the plan's decision board for this card into `host`; false while
   * the plan's read does not hold the card yet. Its approval comes back
   * through `answeredLine`, as every answer given on the page does. */
  mountBoard(host: HTMLElement, cardKey: string): boolean;
  /** Lend the build plan's waves to `host` (null takes them back); false
   * when the Blueprint has no build plan to lend. */
  lendBuild(host: HTMLElement | null): boolean;
  /** The Build plan chapter, Approve in view when `approve`. */
  showBuildPlan(approve: boolean): void;
}

export interface PlanForYouInput {
  /** The plan shown; null for none (the band is not drawn). */
  readonly planId: string | null;
  readonly planName: string;
  /** False until the first board snapshot: the band is not drawn. */
  readonly known: boolean;
  /** BUILD's rows of this plan, in BUILD's order. */
  readonly rows: readonly (OwnerPlanRow | OwnerPrRow)[];
  /** BUILD's rows that are not this plan's, for "2 more wait on you in
   * BUILD". */
  readonly buildOthers: number;
  readonly margoBusy: boolean;
  /** Of these heists, how many no minion has started yet. */
  readonly notStarted: (keys: readonly string[]) => number;
}

interface RowParts {
  readonly row: HTMLElement;
  readonly chip: HTMLElement;
  readonly title: HTMLElement;
  readonly sub: HTMLElement;
  readonly age: HTMLElement;
  readonly slot: HTMLElement;
  line: BandLine | null;
}

export class PlanForYouBand {
  private readonly head: HTMLElement;
  private readonly pill: HTMLElement;
  private readonly headline: HTMLElement;
  private readonly more: HTMLAnchorElement;
  private readonly rowsBox: HTMLElement;
  /** BUILD's "+N older pending" button for the rows past its window. */
  private readonly moreButton: HTMLButtonElement;
  private readonly said: HTMLElement;
  private readonly parts = new Map<string, RowParts>();
  private input: PlanForYouInput | null = null;
  /** The row whose answer is open under it, and its panel. */
  /** The answer open under its row; `waiting` holds the build plan's place
   * while it is not drawn yet (it is lent on the next draw that can). */
  private open: { readonly actionId: string; readonly panel: HTMLElement; readonly kind: BandLine['kind']; waiting: HTMLElement | null } | null = null;
  /** Answers given on this page, by the row they answered, for the plan. */
  private answers = new Map<string, BandAnswer & { readonly rowTs: string | null }>();
  private answersFor: string | null = null;
  /** The plan and count last drawn, to say a change once. */
  private drawn: { readonly planId: string; readonly count: number } | null = null;
  /** The button that opened the deck, for the focus when it closes. */
  private deckFrom: string | null = null;
  private ageTimer: ReturnType<typeof setInterval> | null = null;
  /** BUILD's window (owner ruling 2026-12-19: "we need the same
   * behaviour"): the first six rows, the rest behind BUILD's button; once
   * shown they stay shown, as on BUILD. */
  private expanded = false;
  /** The first row behind the window, for the focus when it opens. */
  private firstBehind: string | null = null;

  constructor(readonly root: HTMLElement, private readonly hooks: PlanForYouHooks) {
    root.classList.add('plan-fy');
    root.setAttribute('role', 'region');
    root.setAttribute('aria-labelledby', 'plan-fy-headline');
    root.hidden = true;
    this.head = el('div', 'plan-fy__head');
    this.pill = el('span', 'plan-fy__pill');
    this.pill.append(el('i', 'plan-fy__dot'), 'FOR YOU');
    this.pill.querySelector('i')!.setAttribute('aria-hidden', 'true');
    this.headline = el('h2', 'plan-fy__headline');
    this.headline.id = 'plan-fy-headline';
    // The focus lands here when what had it in the band went.
    this.headline.tabIndex = -1;
    this.more = el('a', 'plan-fy__more');
    this.more.href = '/';
    this.head.append(this.pill, this.headline, this.more);
    this.rowsBox = el('div', 'plan-fy__rows');
    this.rowsBox.setAttribute('role', 'list');
    // A count change is said once, here; the rows themselves stay quiet.
    this.said = el('p', 'plan-fy__said');
    this.said.setAttribute('role', 'status');
    this.said.setAttribute('aria-live', 'polite');
    this.moreButton = el('button', 'board-band__more plan-fy__more-rows');
    this.moreButton.type = 'button';
    this.moreButton.hidden = true;
    this.moreButton.addEventListener('click', () => this.showAll());
    root.append(this.head, this.rowsBox, this.moreButton, this.said);
    // Escape in an open answer folds it, the focus back on its button. A
    // control inside that used Escape for itself (a heist's panel) keeps it.
    root.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || event.defaultPrevented || this.open === null) return;
      if (!(event.target instanceof Node) || !this.open.panel.contains(event.target)) return;
      event.preventDefault();
      this.fold(true);
    });
    // The room under the band fits what the folded band leaves of the
    // window (plan-for-you.css): an open answer is not counted, so the
    // page scrolls to it and the room keeps its height.
    if (typeof ResizeObserver !== 'undefined') new ResizeObserver(() => this.measure()).observe(root);
  }

  /** The sticky bar's height, as the page measures it (`--chrome-h`). */
  private chromeHeight(): number {
    const view = this.root.ownerDocument.defaultView;
    const measured = view === null ? Number.NaN : parseFloat(view.getComputedStyle(this.root.ownerDocument.documentElement).getPropertyValue('--chrome-h'));
    return Number.isFinite(measured) ? measured : 72;
  }

  /** The folded band's height, as `--plan-fy-h` on the page. */
  private measure(): void {
    const page = this.root.ownerDocument.documentElement;
    const open = this.open?.panel.isConnected === true ? this.open.panel.offsetHeight + 8 : 0;
    const height = this.root.hidden ? 0 : Math.max(0, this.root.offsetHeight - open);
    page.style.setProperty('--plan-fy-h', `${height}px`);
  }

  /** The rows the owner answered here that BUILD still lists: they stop
   * counting at once. */
  answeredIds(): ReadonlySet<string> {
    return new Set([...this.answers.keys()]);
  }

  /** The band's own count: BUILD's rows of the plan, less those answered here. */
  count(): number {
    return this.lines().filter((line) => !this.answers.has(line.actionId)).length;
  }

  /** An answer given on this page: the row turns yellow. */
  answered(answer: BandAnswer): void {
    const planId = this.input?.planId ?? null;
    if (planId === null) return;
    if (this.answersFor !== planId) {
      this.answers.clear();
      this.answersFor = planId;
    }
    const listed = this.input?.rows.find((row) => row.actionId === answer.actionId) ?? null;
    this.answers.set(answer.actionId, { ...answer, rowTs: listed === null ? null : listed.kind === 'pr' ? listed.pr.checkedAt : listed.ts });
    if (this.open?.actionId === answer.actionId) this.fold(false);
    this.draw();
    // The yellow row takes the focus that was in the answer, so its words
    // are heard.
    // Behind the window, BUILD's button says it ("+1 answered").
    const active = document.activeElement;
    if (active === null || active === document.body || !active.isConnected) {
      (this.parts.get(answer.actionId)?.row ?? (this.moreButton.hidden ? null : this.moreButton))?.focus({ preventScroll: true });
    }
  }

  /** An answer given anywhere on the page to the row `match` finds (a
   * board approved in the deck, the build plan approved in its chapter):
   * that row turns yellow. False when the band lists no such row. */
  answeredLine(match: (line: BandLine) => boolean, answer: Omit<BandAnswer, 'actionId' | 'chip'>): boolean {
    const line = this.lines().find((candidate) => !this.answers.has(candidate.actionId) && match(candidate));
    if (line === undefined) return false;
    this.answered({ ...answer, actionId: line.actionId, chip: line.chip });
    return true;
  }

  /** The deck put away with cards answered: Margo reads them next. Tied
   * to the questions row once no card of it waits, else a row of its own. */
  deckAnswered(count: number, noneWaits: boolean, planId: string): void {
    if (count <= 0) return;
    const questions = noneWaits ? this.lines().find((line) => line.kind === 'questions') : undefined;
    this.answered({
      actionId: questions?.actionId ?? `deck:${planId}`,
      chip: 'Questions',
      who: 'Margo',
      words: deckAnswerWords(count),
      handed: [],
      at: new Date().toISOString(),
    });
  }

  /** Where the focus goes when what had it went: the band's first button,
   * else its headline. */
  fallbackFocus(): HTMLElement {
    return this.rowsBox.querySelector<HTMLElement>('.plan-fy__act') ?? this.headline;
  }

  /** The deck put away: the focus goes back to the row's button that
   * opened it, while it is there. */
  deckClosed(): HTMLElement | null {
    const from = this.deckFrom;
    this.deckFrom = null;
    if (from === null) return null;
    const parts = this.parts.get(from);
    if (parts === undefined || !parts.row.isConnected) {
      // Answered in the deck, its row went behind the window: BUILD's button.
      const behind = this.answers.has(from) || this.lines().some((line) => line.actionId === from);
      return behind && !this.moreButton.hidden ? this.moreButton : null;
    }
    // Answered in the deck, the row is yellow: it takes the focus, so its
    // words are heard.
    return parts.slot.querySelector<HTMLElement>('button, a[href]') ?? (parts.row.dataset['kind'] === 'answered' ? parts.row : null);
  }

  /** The end card's "See what waits": the band in view, the focus on its
   * first button. */
  focusFirst(): boolean {
    if (this.root.hidden) return false;
    const first = this.rowsBox.querySelector<HTMLElement>('.plan-fy__act');
    this.root.scrollIntoView?.({ block: 'start' });
    (first ?? this.headline).focus({ preventScroll: true });
    return true;
  }

  /** Opens the first row of these kinds as its button does (BUILD's "Open
   * the build plan" arriving); false when none is on the band. */
  openKind(kinds: readonly BandKind[]): boolean {
    const line = this.lines().find((candidate) => kinds.includes(candidate.kind));
    if (line === undefined) return false;
    this.reveal(line.actionId);
    if (this.open?.actionId !== line.actionId) this.press(line.actionId);
    return true;
  }

  /** A card's link from BUILD opened the deck at the card: its row shows,
   * the window opened if it was behind it. False when no row is the card's. */
  revealCard(key: string): boolean {
    const line = this.lines().find((candidate) => candidate.cardKey === key);
    if (line === undefined) return false;
    this.reveal(line.actionId);
    return true;
  }

  /** The plan changed or the page leaves it: a lent build plan goes back. */
  close(): void {
    if (this.open !== null) this.fold(false);
  }

  update(input: PlanForYouInput): void {
    const planChanged = this.input?.planId !== input.planId;
    if (planChanged) {
      this.close();
      this.answers.clear();
      this.answersFor = input.planId;
    }
    this.input = input;
    const held = this.open?.panel.isConnected === true ? { panel: this.open.panel, top: this.open.panel.getBoundingClientRect().top } : null;
    this.prune();
    this.draw();
    this.lendWaiting();
    // A row coming or going above the open answer leaves the answer where
    // it stood, as the build plan keeps what the pointer is on (#693).
    if (held !== null && this.open?.panel === held.panel && held.panel.isConnected) {
      const moved = held.panel.getBoundingClientRect().top - held.top;
      if (Math.abs(moved) >= 1) this.root.ownerDocument.defaultView?.scrollBy(0, moved);
    }
  }

  /** A build plan not drawn when its row opened (BUILD's link arriving
   * before the plan was read) is lent once it is. */
  private lendWaiting(): void {
    const open = this.open;
    const host = open?.waiting ?? null;
    if (open == null || host === null || !this.hooks.lendBuild(host)) return;
    host.querySelector(':scope > .plan-fy__reading')?.remove();
    open.waiting = null;
    this.measure();
  }

  dispose(): void {
    this.close();
    if (this.ageTimer !== null) clearInterval(this.ageTimer);
    this.ageTimer = null;
  }

  // ── Drawing ──

  private lines(): readonly BandLine[] {
    return (this.input?.rows ?? []).map(bandLine);
  }

  /** Yellow rows go once GC has taken their answer on; an answer to a row
   * BUILD now lists afresh (a new question since) gives way to it. */
  private prune(): void {
    const input = this.input;
    if (input === null) return;
    for (const [id, answer] of [...this.answers]) {
      const row = input.rows.find((candidate) => candidate.actionId === id) ?? null;
      const ts = row === null ? null : row.kind === 'pr' ? row.pr.checkedAt : row.ts;
      if (row !== null && answer.rowTs !== null && ts !== answer.rowTs) {
        this.answers.delete(id);
        continue;
      }
      const facts: AnswerFacts = { listed: row !== null, margoBusy: input.margoBusy, notStarted: input.notStarted(answer.handed) };
      if (!answerStays(answer, facts)) this.answers.delete(id);
    }
  }

  private draw(): void {
    const input = this.input;
    if (input === null || !input.known || input.planId === null) {
      this.root.hidden = true;
      this.drawn = null;
      this.ageEvery(false);
      this.measure();
      return;
    }
    this.root.hidden = false;
    const lines = this.lines();
    const waiting = lines.filter((line) => !this.answers.has(line.actionId));
    const yellow = [...this.answers.values()];
    const count = waiting.length;
    const empty = waiting.length === 0 && yellow.length === 0;
    this.root.dataset['state'] = empty ? 'clear' : count === 0 ? 'answered' : waiting.some((line) => line.tone === 'question') ? 'question' : 'ready';
    this.root.dataset['count'] = String(count);
    this.pill.dataset['tone'] = this.root.dataset['state'];
    this.headline.textContent = forYouHeadline(count, input.planName, yellow.length > 0);
    const more = buildMoreWords(input.buildOthers, !empty);
    this.more.hidden = more === null;
    this.more.textContent = more === null ? '' : `· ${more} ›`;
    this.more.title = 'BUILD: everything that waits on you, this plan included';

    // An open build plan whose draft was agreed (#808 A5): the Blueprint's
    // row goes as the build plan's row comes, in the same snapshot, and the
    // build plan stays open under it, Approve live where the focus was.
    const goneOpen = this.open !== null && !waiting.some((line) => line.actionId === this.open!.actionId) ? this.open : null;
    const buildNow = goneOpen?.kind === 'agree' ? waiting.find((line) => line.kind === 'build') ?? null : null;
    if (goneOpen !== null && buildNow !== null) {
      this.open = { actionId: buildNow.actionId, panel: goneOpen.panel, kind: 'build', waiting: goneOpen.waiting };
      goneOpen.panel.id = 'plan-fy-open-build';
      goneOpen.panel.dataset['kind'] = 'build';
    }
    // An open answer whose row went (answered elsewhere, or GC took it)
    // folds; the focus on it goes to the band's headline.
    if (this.open !== null && !waiting.some((line) => line.actionId === this.open!.actionId)) {
      const had = this.open.panel.contains(document.activeElement);
      this.fold(false);
      if (had) this.headline.focus({ preventScroll: true });
    }

    // BUILD's window over what waits, then the answers given here, as
    // BUILD keeps its answered rows last. An answer open under its row is
    // never behind it: the window opens, as BUILD's does for a row an
    // action reaches.
    const ids = [...waiting.map((line) => line.actionId), ...yellow.map((answer) => answer.actionId)];
    if (this.open !== null && ids.indexOf(this.open.actionId) >= ownerWindow(ids, false).rows.length) this.expanded = true;
    const window = ownerWindow(ids, this.expanded);
    const inWindow = new Set(window.rows);
    const behind = ids.slice(window.rows.length);
    const behindAnswered = behind.filter((id) => this.answers.has(id)).length;
    this.firstBehind = behind[0] ?? null;
    this.moreButton.hidden = window.hidden === 0;
    this.moreButton.textContent = window.hidden === 0 ? '' : ownerHiddenWords(behind.length - behindAnswered, behindAnswered);
    this.moreButton.setAttribute('aria-expanded', String(this.expanded));

    const order: HTMLElement[] = [];
    const keep = new Set<string>();
    for (const line of waiting) {
      if (!inWindow.has(line.actionId)) continue;
      const parts = this.partsFor(line.actionId);
      this.drawLine(parts, line);
      keep.add(line.actionId);
      order.push(parts.row);
      if (this.open?.actionId === line.actionId) order.push(this.open.panel);
    }
    for (const answer of yellow) {
      if (!inWindow.has(answer.actionId)) continue;
      const parts = this.partsFor(answer.actionId);
      this.drawAnswer(parts, answer);
      keep.add(answer.actionId);
      order.push(parts.row);
    }
    // The focus in the open answer (Approve, after an agreement) stays
    // there when its row changes place and the answer moves with it.
    const inOpen = this.open !== null && document.activeElement instanceof HTMLElement && this.open.panel.contains(document.activeElement) ? document.activeElement : null;
    // A row that went (answered in another tab) takes the focus on its
    // button with it: the focus stays in the band, on its first button.
    let lost = false;
    for (const [id, parts] of [...this.parts]) {
      if (keep.has(id)) continue;
      if (parts.row.contains(document.activeElement)) lost = true;
      parts.row.remove();
      this.parts.delete(id);
    }
    this.place(order);
    if (inOpen !== null && inOpen.isConnected && document.activeElement !== inOpen) inOpen.focus({ preventScroll: true });
    else if (lost) this.fallbackFocus().focus({ preventScroll: true });

    // Said once, when the count of the plan drawn changes.
    if (this.drawn !== null && this.drawn.planId === input.planId && this.drawn.count !== count) {
      this.said.textContent = countAnnouncement(count, input.planName);
    }
    this.drawn = { planId: input.planId, count };
    this.ageEvery(waiting.length > 0);
    this.measure();
  }

  /** Put the rows in order, moving only what is out of place: a node that
   * moves drops the focus (a board's note being typed). */
  private place(order: readonly HTMLElement[]): void {
    order.forEach((node, index) => {
      if (this.rowsBox.children[index] !== node) this.rowsBox.insertBefore(node, this.rowsBox.children[index] ?? null);
    });
    while (this.rowsBox.children.length > order.length) this.rowsBox.lastElementChild!.remove();
  }

  private partsFor(actionId: string): RowParts {
    const known = this.parts.get(actionId);
    if (known !== undefined) return known;
    const row = el('div', 'plan-fy__row');
    row.setAttribute('role', 'listitem');
    row.dataset['actionId'] = actionId;
    const chip = el('span', 'pp-chip plan-fy__kind');
    const title = el('span', 'plan-fy__title');
    const sub = el('span', 'plan-fy__sub');
    const words = el('span', 'plan-fy__words');
    words.append(title, sub);
    const age = el('span', 'lbl plan-fy__age');
    const slot = el('span', 'plan-fy__slot');
    row.append(chip, words, age, slot);
    const parts: RowParts = { row, chip, title, sub, age, slot, line: null };
    this.parts.set(actionId, parts);
    return parts;
  }

  private drawLine(parts: RowParts, line: BandLine): void {
    parts.row.dataset['tone'] = line.tone;
    parts.row.dataset['kind'] = line.kind;
    parts.row.removeAttribute('tabindex');
    parts.chip.textContent = line.chip;
    parts.title.textContent = line.title;
    // A colon joins the sentence to the words after it (plan-for-you.css),
    // never after a question mark, and not on a phone, which hides them.
    parts.title.dataset['join'] = line.sub !== '' && !/[?.!:]$/u.test(line.title) ? 'colon' : '';
    parts.sub.textContent = line.sub;
    parts.age.textContent = bandAge(line);
    parts.age.hidden = false;
    const same = parts.line !== null && parts.line.kind === line.kind && parts.line.href === line.href && parts.slot.firstElementChild !== null && !parts.slot.querySelector('.plan-fy__on');
    parts.line = line;
    const isOpen = this.open?.actionId === line.actionId;
    if (same) {
      const act = parts.slot.firstElementChild as HTMLElement;
      sayAct(act, line, isOpen);
      if (act instanceof HTMLButtonElement && line.hide !== null) act.setAttribute('aria-expanded', String(isOpen));
      return;
    }
    parts.slot.replaceChildren(this.actFor(line, isOpen));
  }

  /** The row's one button. */
  private actFor(line: BandLine, isOpen: boolean): HTMLElement {
    const name = this.input?.planName ?? '';
    if (line.kind === 'pr') {
      if (line.href === null) return el('span', 'lbl plan-fy__nolink', 'PR link unavailable');
      const link = el('a', 'pp-btn plan-sm plan-fy__act plan-fy__act--ready');
      sayAct(link, line, false);
      link.href = line.href;
      link.target = '_blank';
      link.rel = 'noreferrer';
      link.dataset['focus'] = `fy:${line.actionId}`;
      link.title = 'Opens the pull request on its host: merging stays your call there';
      return link;
    }
    const act = el('button', `pp-btn plan-sm plan-fy__act${line.tone === 'ready' ? ' plan-fy__act--ready' : ''}`);
    act.type = 'button';
    sayAct(act, line, isOpen);
    act.dataset['focus'] = `fy:${line.actionId}`;
    if (line.hide !== null) {
      act.setAttribute('aria-expanded', String(isOpen));
      act.setAttribute('aria-controls', `plan-fy-open-${line.kind}`);
    }
    act.title = line.kind === 'board' ? `Shows the board here, at the page's width`
      : line.kind === 'questions' ? `Opens the questions on ${planNameInText(name)}, one at a time`
        : line.kind === 'conflict' ? 'Opens the conflict card'
          : line.kind === 'agree' ? 'Shows the build plan here, with Agree the Blueprint'
            : 'Shows the build plan here, with Approve';
    act.addEventListener('click', () => this.press(line.actionId));
    return act;
  }

  /** A yellow row: answered, and who is on it. */
  private drawAnswer(parts: RowParts, answer: BandAnswer): void {
    parts.line = null;
    parts.row.dataset['tone'] = 'answered';
    parts.row.dataset['kind'] = 'answered';
    // It takes the focus after the answer, so its words are heard.
    parts.row.tabIndex = -1;
    parts.chip.textContent = answer.chip;
    parts.title.textContent = answer.words;
    parts.title.dataset['join'] = '';
    parts.sub.textContent = '';
    parts.age.hidden = true;
    const on = el('span', 'pp-chip plan-fy__on', `${answer.who} is on it`);
    if (parts.slot.firstElementChild?.textContent !== on.textContent) parts.slot.replaceChildren(on);
  }

  private press(actionId: string): void {
    const line = this.lines().find((candidate) => candidate.actionId === actionId);
    if (line === undefined) return;
    const phone = typeof matchMedia === 'function' && matchMedia(PHONE).matches;
    if (line.kind === 'questions' || line.kind === 'conflict' || (line.kind === 'board' && phone)) {
      this.fold(false);
      this.deckFrom = actionId;
      this.hooks.openDeck(line.cardKey);
      return;
    }
    if ((line.kind === 'build' || line.kind === 'repository' || line.kind === 'agree') && phone) {
      this.fold(false);
      this.hooks.showBuildPlan(true);
      return;
    }
    if (this.open?.actionId === actionId) {
      this.fold(true);
      return;
    }
    this.fold(false);
    this.unfold(line);
  }

  /** BUILD's button: every row, from now on; the focus goes on to the
   * first row it showed. */
  private showAll(): void {
    if (this.expanded) return;
    const first = this.firstBehind;
    this.expanded = true;
    this.draw();
    const shown = first === null ? undefined : this.parts.get(first);
    const target = shown === undefined ? null
      : shown.slot.querySelector<HTMLElement>('button, a[href]') ?? (shown.row.dataset['kind'] === 'answered' ? shown.row : null);
    (target ?? this.fallbackFocus()).focus({ preventScroll: true });
  }

  /** A row behind the window that an action reaches: the window opens
   * first, as BUILD's does (board.ts, "Go to For You"). */
  private reveal(actionId: string): void {
    if (this.expanded || this.parts.has(actionId)) return;
    this.expanded = true;
    this.draw();
  }

  /** The answer, under its row at the band's width. */
  private unfold(line: BandLine): void {
    const panel = el('div', 'plan-fy__open');
    panel.id = `plan-fy-open-${line.kind}`;
    panel.dataset['kind'] = line.kind;
    this.open = { actionId: line.actionId, panel, kind: line.kind, waiting: null };
    if (line.kind === 'board' && line.cardKey !== null) {
      const host = el('div', 'plan-fy__board');
      panel.append(host);
      if (!this.hooks.mountBoard(host, line.cardKey)) host.append(el('p', 'plan-fy__reading', 'Reading the board…'));
    } else {
      const bar = el('div', 'plan-fy__open-bar');
      const whole = el('button', 'pp-btn pp-btn--secondary plan-sm plan-fy__whole', 'See the whole build plan ›');
      whole.type = 'button';
      whole.addEventListener('click', () => {
        this.fold(false);
        this.hooks.showBuildPlan(false);
      });
      bar.append(whole);
      const host = el('div', 'plan-fy__build');
      panel.append(bar, host);
      if (!this.hooks.lendBuild(host)) {
        host.append(el('p', 'plan-fy__reading', 'The build plan is not drawn yet.'));
        this.open.waiting = host;
      }
    }
    this.draw();
    // Approve, or the board, in view under the row, clear of the sticky bar
    // (scroll-margin in plan-for-you.css). One taller than the window shows
    // from its row down, its question first.
    const room = (this.root.ownerDocument.defaultView?.innerHeight ?? 0) - this.chromeHeight();
    if (panel.offsetHeight > 0 && panel.offsetHeight + 16 > room) this.parts.get(line.actionId)?.row.scrollIntoView?.({ block: 'start' });
    else panel.scrollIntoView?.({ block: 'nearest' });
  }

  /** Fold the open answer; with `focus`, onto its row's button. */
  private fold(focus: boolean): void {
    const open = this.open;
    if (open === null) return;
    this.open = null;
    if (open.kind === 'build' || open.kind === 'repository' || open.kind === 'agree') this.hooks.lendBuild(null);
    open.panel.remove();
    const parts = this.parts.get(open.actionId);
    const act = parts?.slot.querySelector<HTMLButtonElement>('button.plan-fy__act') ?? null;
    if (act !== null && parts?.line !== null && parts?.line !== undefined) {
      sayAct(act, parts.line, false);
      act.setAttribute('aria-expanded', 'false');
    }
    if (focus) act?.focus({ preventScroll: true });
  }

  /** Ages said again while a row shows one; no timer otherwise. */
  private ageEvery(on: boolean): void {
    if (!on) {
      if (this.ageTimer !== null) clearInterval(this.ageTimer);
      this.ageTimer = null;
      return;
    }
    if (this.ageTimer !== null) return;
    this.ageTimer = setInterval(() => {
      // A no-checks ready row lapsed with no newer snapshot: drop it here
      // too (BUILD's row model, owner-band.ts prRowLapsed).
      const input = this.input;
      if (input !== null) {
        const live = liveOwnerRows(input.rows, Date.now());
        if (live !== input.rows) {
          this.update({ ...input, rows: live });
          return;
        }
      }
      for (const parts of this.parts.values()) {
        if (parts.line !== null) parts.age.textContent = bandAge(parts.line);
      }
    }, AGE_EVERY_MS);
  }
}

/** A row's button words: the whole words, and a phone's short ones
 * (plan-for-you.css shows one of the two); its name is the whole words. */
function sayAct(act: HTMLElement, line: BandLine, isOpen: boolean): void {
  const words = isOpen && line.hide !== null ? line.hide : line.action;
  const short = isOpen && line.hide !== null ? 'Hide' : line.short;
  if (act.dataset['words'] === words) return;
  act.dataset['words'] = words;
  act.setAttribute('aria-label', words);
  const whole = el('span', 'plan-fy__whole-words', words);
  const brief = el('span', 'plan-fy__short-words', short);
  brief.setAttribute('aria-hidden', 'true');
  act.replaceChildren(whole, brief);
}
