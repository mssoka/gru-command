/**
 * The Blueprint as six chapters (#693, owner ruling 2026-12-19, look C
 * "Chapters"; docs/PLAN-ROOM.md "The Plan room page"): a road of six
 * numbered stops (a role tablist, in How it works' look) over one chapter
 * card, with Back, "N of 6" and a named Next under it, and an end card after
 * the last.
 *
 * The chapters do not draw the Blueprint: its host (web/src/ui/plan-blueprint.ts)
 * keeps its three mounts and its parts, and this card holds the host's root.
 * Which blocks and mounts a chapter shows is the card's `data-chapter`, read
 * by the stylesheet (plan-room.css "The chapters"), so a part that draws
 * again, or a block that comes or goes, needs no word from here. What the
 * card needs to know of the drawing (is the chapter empty, is What changed?
 * up, is the Blueprint one to page through at all) it reads from the mounts
 * whenever they change.
 *
 * - Story order: The idea, How it works, Requirements, How it's built,
 *   Decisions, Build plan. "What is there today" is in How it's built.
 * - One chapter on screen; a long one scrolls inside the card, and the road
 *   and the footer stay put.
 * - Next and Back move the focus to the chapter's heading; the card slides
 *   (transform only, and not at all under reduced motion). Finish, at the
 *   last stop, shows the end card and puts the focus on it.
 * - ← → move between the stops and show each; Home and End go to the ends.
 *   Tab reaches the chosen stop once.
 * - A link into a section (`reveal`) opens its chapter and flashes the spot.
 * - Folded (owner 2026-12-20, an approved plan): the road, the chapter's
 *   heading and the footer go, and Build plan stays on screen under the
 *   page's standing band; anything that leads into a section (`show`,
 *   `reveal`, What changed?) unfolds first. Without an end (`setEndless`)
 *   the last stop has no Finish and no end card: the band says what it said.
 */

import type { BlueprintBlockKey } from '../lib/plan-blueprint.js';
import { el, keepingFocus } from './dom.js';

export type ChapterKey = 'idea' | 'flow' | 'requirements' | 'built' | 'decisions' | 'build';

export interface Chapter {
  readonly key: ChapterKey;
  readonly name: string;
  /** The Blueprint's blocks it shows (web/src/lib/plan-blueprint.ts). */
  readonly blocks: readonly BlueprintBlockKey[];
  /** What it says when the version on screen has nothing for it. */
  readonly empty: string;
}

/** The six chapters, in story order (owner ruling 2026-12-19). */
export const CHAPTERS: readonly Chapter[] = [
  { key: 'idea', name: 'The idea', blocks: ['what', 'who', 'done', 'scope'], empty: 'This version does not say what the idea is yet.' },
  { key: 'flow', name: 'How it works', blocks: [], empty: 'This version has no drawing of How it works yet.' },
  { key: 'requirements', name: 'Requirements', blocks: ['requirements'], empty: 'This version has no requirements yet.' },
  { key: 'built', name: 'How it\'s built', blocks: ['today', 'how'], empty: 'This version does not say how it is built yet.' },
  { key: 'decisions', name: 'Decisions', blocks: ['decisions', 'assumed', 'parked'], empty: 'Nothing is decided yet: no answers, no assumptions and no ideas for later.' },
  { key: 'build', name: 'Build plan', blocks: ['build'], empty: 'This version has no build plan yet.' },
];

const BY_KEY = new Map(CHAPTERS.map((chapter, index) => [chapter.key, { chapter, index }]));

function chapterAt(key: ChapterKey): { readonly chapter: Chapter; readonly index: number } {
  const found = BY_KEY.get(key);
  if (found === undefined) throw new Error(`plan chapters: "${key}" is not one of the six chapters`);
  return found;
}

/** The chapter a Blueprint block is in. */
export function chapterOfBlock(block: string): ChapterKey | null {
  return CHAPTERS.find((chapter) => (chapter.blocks as readonly string[]).includes(block))?.key ?? null;
}

/** The chapter a change in What changed? is in, by the block it names
 * (`data-block`: a section, `requirements`, `flow`, `decisions`, `assumed`,
 * `parked` or `build`), or null for one it does not know. */
export function chapterOfChange(block: string): ChapterKey | null {
  return block === 'flow' ? 'flow' : chapterOfBlock(block);
}

/** The chapter a plan conflict's part is in (`requirement-R2`, `step-pay`,
 * `assumption-cash`, `heist-export`), or null for a part it does not name. */
export function chapterOfPart(part: string): ChapterKey | null {
  if (part.startsWith('requirement-')) return 'requirements';
  if (part.startsWith('step-')) return 'flow';
  if (part.startsWith('assumption-')) return 'decisions';
  if (part.startsWith('heist-')) return 'build';
  return null;
}

/** The chapter a note's or a Challenge finding's place is in (`on.part` and
 * `on.key`, src/plans/notes.ts), or null for one on no chapter: a picture,
 * or a card. */
export function chapterOfPlace(part: string, key: string): ChapterKey | null {
  switch (part) {
    case 'section': return chapterOfBlock(key);
    case 'requirement': return 'requirements';
    case 'assumption':
    case 'idea': return 'decisions';
    case 'build':
    case 'heist': return 'build';
    default: return null;
  }
}

/** A stop's dot: coral for something only the owner can answer, green on
 * Build plan when it is ready to approve. */
export type ChapterDot = 'wait' | 'ready';

/** The chapter a plan opens on: Build plan once a build was approved,
 * else The idea. A dot no longer picks it: what waits on the owner is on
 * FOR YOU, above the room (owner ruling 2026-12-19, option A of
 * `.lavish/plan-for-you/plan-for-you.html`, replacing that part of the
 * Chapters ruling). */
export function openingChapter(approved: boolean): ChapterKey {
  return approved ? 'build' : 'idea';
}

function sameChapters(a: ReadonlySet<ChapterKey> | null, b: ReadonlySet<ChapterKey> | null): boolean {
  if (a === null || b === null) return a === b;
  return a.size === b.size && [...a].every((key) => b.has(key));
}

/** The CSS class that slides the card on, by the way it moves. */
const SLIDE: Readonly<Record<'next' | 'back', string>> = { next: 'plan-chapter--next', back: 'plan-chapter--back' };

/** How long a flashed spot stays lit (plan-room.css, plan-chapter-flash). */
export const FLASH_MS = 1_600;

export interface PlanChaptersOptions {
  /** The Blueprint host's root (`#plan-doc-body`): it goes into the card. */
  readonly body: HTMLElement;
  /** Fills the end card's rows between its heading and its buttons: what
   * waits on the owner and the build plan's state. Called each time the end
   * card shows, and again on `refreshEnd`. */
  readonly endRows: (into: HTMLElement) => void;
  /** The version the end card names, or null with none. */
  readonly version: () => number | null;
  /** Another chapter is on screen, or the end card. */
  readonly onChange?: (key: ChapterKey, ending: boolean) => void;
  /** A link, What changed? or code showed a chapter while folded: the walk
   * is open again (`folded` is false by now). */
  readonly onUnfold?: () => void;
}

export interface ShowHow {
  /** Where the focus goes: the chapter's heading (Next, Back, a link), the
   * chosen stop (a stop pressed or moved to with the keys), or nowhere. */
  readonly focus: 'heading' | 'tab' | 'none';
  /** Slide the card on: forward, back, or (null) not at all. */
  readonly slide?: 'next' | 'back' | null;
}

export class PlanChapters {
  /** The road: the stops, and "3 of 6 · Requirements" under them on a phone. */
  readonly road: HTMLElement;
  /** The chapter card: the chapter (or the end card) and its footer. */
  readonly card: HTMLElement;
  /** The tabpanel: the chapter's heading, then the Blueprint's host root. */
  readonly panel: HTMLElement;

  private readonly body: HTMLElement;
  private readonly options: PlanChaptersOptions;
  private readonly tablist: HTMLElement;
  private readonly walk: HTMLElement;
  private readonly where: HTMLElement;
  private readonly tabs = new Map<ChapterKey, { readonly tab: HTMLButtonElement; readonly dot: HTMLElement; readonly changed: HTMLElement; readonly said: HTMLElement }>();
  private readonly head: HTMLElement;
  private readonly title: HTMLElement;
  private readonly titleNumber: HTMLElement;
  private readonly titleName: HTMLElement;
  private readonly empty: HTMLElement;
  private readonly foot: HTMLElement;
  private readonly backButton: HTMLButtonElement;
  private readonly backName: HTMLElement;
  private readonly position: HTMLElement;
  private readonly nextButton: HTMLButtonElement;
  private readonly nextName: HTMLElement;
  private readonly end: HTMLElement;
  private readonly endLabel: HTMLElement;
  private readonly endRows: HTMLElement;
  private readonly watcher: MutationObserver | null;
  /** Watching the mounts: from a plan's parts drawn until none are. */
  private watching = false;
  /** Each lit spot's timer, to put it out. */
  private readonly flashTimers = new Map<ReturnType<typeof setTimeout>, HTMLElement>();

  private key: ChapterKey = 'idea';
  private ending = false;
  private dots: ReadonlyMap<ChapterKey, ChapterDot> = new Map();
  /** Paged through at all: off for a phase-1 Blueprint (one Markdown text)
   * and while there is none. */
  private paged = false;
  /** While What changed? is up, paged: the chapters with a change, each
   * with a blue mark on its stop; null otherwise. */
  private changes: ReadonlySet<ChapterKey> | null = null;
  /** The walk is put away: Build plan alone, under the standing band. */
  private foldedNow = false;
  /** No end card and no Finish: an approved plan's band says it all. */
  private endless = false;

  constructor(options: PlanChaptersOptions) {
    this.options = options;
    this.body = options.body;

    // ── The road: six numbered stops on a line, in How it works' look.
    this.road = el('div', 'plan-road');
    this.road.id = 'plan-road';
    this.tablist = el('div', 'plan-road__stops');
    this.tablist.id = 'plan-tabs';
    this.tablist.setAttribute('role', 'tablist');
    this.tablist.setAttribute('aria-label', 'Blueprint sections');
    const line = el('span', 'plan-road__line');
    line.setAttribute('aria-hidden', 'true');
    this.walk = el('span', 'plan-road__walk');
    line.append(this.walk);
    this.tablist.append(line);
    CHAPTERS.forEach((chapter, index) => {
      const tab = el('button', 'plan-road__stop');
      tab.type = 'button';
      tab.id = `plan-tab-${chapter.key}`;
      tab.dataset['chapter'] = chapter.key;
      tab.setAttribute('role', 'tab');
      tab.setAttribute('aria-controls', 'plan-chapter-panel');
      tab.setAttribute('aria-setsize', String(CHAPTERS.length));
      tab.setAttribute('aria-posinset', String(index + 1));
      const coin = el('span', 'plan-road__coin');
      coin.setAttribute('aria-hidden', 'true');
      const dot = el('span', 'plan-road__dot');
      dot.hidden = true;
      // What changed?'s small blue mark: this chapter has changes.
      const changed = el('span', 'plan-road__changed');
      changed.hidden = true;
      coin.append(String(index + 1), dot, changed);
      const said = el('span', 'plan-road__sr', '');
      tab.append(coin, el('span', 'plan-road__name', chapter.name), said);
      tab.addEventListener('click', () => this.show(chapter.key, { focus: 'tab', slide: this.slideTo(chapter.key) }));
      this.tablist.append(tab);
      this.tabs.set(chapter.key, { tab, dot, changed, said });
    });
    this.tablist.addEventListener('keydown', (event) => this.onKey(event));
    // On a phone the names go; this says where the reader is.
    this.where = el('p', 'plan-road__where');
    this.where.setAttribute('aria-hidden', 'true');
    this.road.append(this.tablist, this.where);

    // ── The chapter: its heading, then the Blueprint's host root.
    this.panel = el('div', 'plan-chapter__panel');
    this.panel.id = 'plan-chapter-panel';
    this.panel.setAttribute('role', 'tabpanel');
    this.head = el('div', 'plan-chapter__head');
    this.title = el('h3', 'plan-chapter__title');
    this.title.id = 'plan-chapter-title';
    this.title.tabIndex = -1;
    this.titleNumber = el('span', 'plan-chapter__n');
    this.titleNumber.setAttribute('aria-hidden', 'true');
    this.titleName = el('span', 'plan-chapter__name');
    this.title.append(this.titleNumber, this.titleName);
    this.head.append(this.title);
    this.empty = el('p', 'plan-chapter__empty');
    this.empty.id = 'plan-chapter-empty';
    this.empty.hidden = true;
    this.body.classList.add('plan-chapter__body');
    this.panel.append(this.head, this.empty, this.body);

    // ── The footer: Back, where the reader is, and a named Next.
    this.foot = el('div', 'plan-chapter__foot');
    // Back and Next hold the bottom: the note bar never covers them.
    this.foot.dataset['keepClear'] = '';
    this.backButton = el('button', 'pp-btn pp-btn--secondary plan-chapter__back');
    this.backButton.type = 'button';
    this.backButton.id = 'plan-chapter-back';
    this.backName = el('span', 'plan-chapter__back-name');
    const backArrow = el('span', '', '‹ ');
    backArrow.setAttribute('aria-hidden', 'true');
    this.backButton.append(backArrow, 'Back', this.backName);
    this.backButton.addEventListener('click', () => this.back());
    this.position = el('span', 'plan-chapter__pos');
    this.position.id = 'plan-chapter-pos';
    this.nextButton = el('button', 'pp-btn plan-chapter__next');
    this.nextButton.type = 'button';
    this.nextButton.id = 'plan-chapter-next';
    this.nextName = el('span', 'plan-chapter__next-name');
    const nextArrow = el('span', '', ' ›');
    nextArrow.setAttribute('aria-hidden', 'true');
    this.nextButton.append(this.nextName, nextArrow);
    this.nextButton.addEventListener('click', () => this.next());
    this.foot.append(this.backButton, el('span', 'plan-chapter__spacer'), this.position, this.nextButton);

    // ── The end card, after Finish: what is left for the owner.
    this.end = el('div', 'plan-chapter__end');
    this.end.id = 'plan-chapter-end';
    this.end.setAttribute('role', 'group');
    this.end.setAttribute('aria-label', 'End of the Blueprint');
    this.end.tabIndex = -1;
    this.end.hidden = true;
    this.endLabel = el('span', 'lbl plan-chapter__end-label');
    this.endRows = el('div', 'plan-chapter__end-rows');
    const endBack = el('button', 'pp-btn pp-btn--secondary plan-chapter__end-back');
    endBack.type = 'button';
    endBack.id = 'plan-chapter-end-back';
    const endBackArrow = el('span', '', '‹ ');
    endBackArrow.setAttribute('aria-hidden', 'true');
    endBack.append(endBackArrow, `Back: ${CHAPTERS.at(-1)!.name}`);
    endBack.addEventListener('click', () => this.back());
    const again = el('button', 'pp-btn plan-chapter__again');
    again.type = 'button';
    again.id = 'plan-chapter-again';
    const againGlyph = el('span', '', '↺ ');
    againGlyph.setAttribute('aria-hidden', 'true');
    again.append(againGlyph, `Start again from ${CHAPTERS[0]!.name}`);
    again.addEventListener('click', () => this.show(CHAPTERS[0]!.key, { focus: 'heading', slide: 'back' }));
    const endGo = el('div', 'plan-chapter__end-go');
    endGo.append(endBack, again);
    this.end.append(this.endLabel, el('h3', 'plan-chapter__end-title', 'That\'s all six chapters.'), this.endRows, endGo);

    this.card = el('div', 'plan-chapter');
    this.card.id = 'plan-chapter';
    this.card.append(this.panel, this.end, this.foot);
    this.card.addEventListener('animationend', (event) => {
      if (event.target === this.panel || event.target === this.end) this.card.classList.remove(SLIDE.next, SLIDE.back);
    });

    // What the mounts hold decides which chapters are empty, and whether
    // the Blueprint is paged at all: read again whenever they change.
    this.watcher = typeof MutationObserver === 'undefined' ? null : new MutationObserver(() => this.sync());
    this.watch();
    this.paint();
  }

  /** The chapter on screen (Build plan while the end card is up). */
  get current(): ChapterKey {
    return this.key;
  }

  /** The end card is up. */
  get atEnd(): boolean {
    return this.ending;
  }

  /** The walk is folded away: Build plan alone shows. */
  get folded(): boolean {
    return this.foldedNow;
  }

  /** Fold the walk away (Build plan alone, no road, heading or footer) or
   * open it again where Build plan is. The caller says why; `onUnfold` is
   * for the walk opened by a link. */
  fold(folded: boolean): void {
    if (folded === this.foldedNow) return;
    this.foldedNow = folded;
    if (folded) {
      const moved = this.key !== 'build' || this.ending;
      this.key = 'build';
      this.ending = false;
      if (moved) this.panel.scrollTop = 0;
      this.paint();
      if (moved) this.options.onChange?.(this.key, false);
      return;
    }
    this.paint();
  }

  /** No end card and no Finish at the last stop (`true`), or as before. An
   * end card up when it goes gives its place to Build plan; the focus it
   * had goes to the chapter's heading. */
  setEndless(endless: boolean): void {
    if (endless === this.endless) return;
    this.endless = endless;
    if (endless && this.ending) {
      const hadFocus = this.end.contains(document.activeElement);
      this.ending = false;
      this.paint();
      this.options.onChange?.(this.key, false);
      if (hadFocus) this.focusHeading();
      return;
    }
    this.paint();
  }

  /** Show `key`'s chapter: the stop chosen, the card on it, the focus where
   * `how` says. Folded, the walk opens first. */
  show(key: ChapterKey, how: ShowHow): void {
    chapterAt(key);
    this.unfold();
    const moved = key !== this.key || this.ending;
    this.key = key;
    this.ending = false;
    this.paint();
    if (moved) {
      this.panel.scrollTop = 0;
      this.slide(how.slide ?? null);
      this.options.onChange?.(this.key, false);
    }
    if (how.focus === 'heading') this.focusHeading();
    else if (how.focus === 'tab') this.tabs.get(key)!.tab.focus({ preventScroll: true });
  }

  /** Next: the next chapter, or the end card from the last (none without
   * an end). */
  next(): void {
    const { index } = chapterAt(this.key);
    if (this.ending) return;
    const after = CHAPTERS[index + 1];
    if (after !== undefined) {
      this.show(after.key, { focus: 'heading', slide: 'next' });
      return;
    }
    if (this.endless) return;
    this.ending = true;
    this.paint();
    this.slide('next');
    this.options.onChange?.(this.key, true);
    this.end.focus({ preventScroll: true });
  }

  /** Back: from the end card to the last chapter, else the one before. */
  back(): void {
    if (this.ending) {
      this.show(this.key, { focus: 'heading', slide: 'back' });
      return;
    }
    const { index } = chapterAt(this.key);
    const before = CHAPTERS[index - 1];
    if (before !== undefined) this.show(before.key, { focus: 'heading', slide: 'back' });
  }

  /** The dots on the stops: coral where something waits on the owner, green
   * on Build plan when it is ready to approve. */
  setDots(dots: ReadonlyMap<ChapterKey, ChapterDot>): void {
    this.dots = dots;
    this.paint();
  }

  /** The end card's rows again (what waits, the build's state), while it is up. */
  refreshEnd(): void {
    if (this.ending) this.fillEnd();
  }

  /** Put the focus on the end card's control named `key` (its
   * `data-focus`), or on the card when its row went. */
  focusEnd(key: string): void {
    const twin = this.endRows.querySelector<HTMLElement>(`[data-focus="${CSS.escape(key)}"]`);
    (twin ?? this.end).focus({ preventScroll: true });
  }

  /** Bring `target` into view from a link: open the chapter it is in (no
   * slide, the focus left where the caller puts it), then flash it. A spot
   * outside every chapter (the notes' tray, the line over an earlier
   * version) is on every one. */
  reveal(target: Element): void {
    this.unfold();
    const key = this.chapterOf(target);
    if (key !== null && (key !== this.key || this.ending)) this.show(key, { focus: 'none' });
    this.flash(target);
  }

  /** Open the walk again for a link (or What changed?), if it is folded. */
  unfold(): void {
    if (!this.foldedNow) return;
    this.foldedNow = false;
    this.paint();
    this.options.onUnfold?.();
  }

  /** Light `target` up for a moment: the spot a link went to. A whole mount
   * (the diagram, the build plan) is its chapter, not a spot. */
  flash(target: Element): void {
    if (!(target instanceof HTMLElement) || target === this.body || target.parentElement === this.body) return;
    // Lit again, it stays lit its full time.
    for (const [timer, lit] of this.flashTimers) {
      if (lit !== target) continue;
      clearTimeout(timer);
      this.flashTimers.delete(timer);
    }
    target.classList.remove('plan-chapter__flash');
    void target.offsetWidth;
    target.classList.add('plan-chapter__flash');
    const timer = setTimeout(() => {
      this.flashTimers.delete(timer);
      target.classList.remove('plan-chapter__flash');
    }, FLASH_MS);
    this.flashTimers.set(timer, target);
  }

  /** The chapter `target` is in, or null for a spot on every chapter. */
  chapterOf(target: Element): ChapterKey | null {
    const block = target.closest<HTMLElement>('.plan-bp__block[data-block]');
    if (block !== null && this.body.contains(block)) return chapterOfBlock(block.dataset['block']!);
    if (target.closest('.plan-doc__flow, .plan-doc__left') !== null) return 'flow';
    if (target.closest('.plan-doc__build') !== null) return 'build';
    return null;
  }

  /** Read the mounts again: which chapters have something, whether What
   * changed? is up and which chapters it changes, whether the Blueprint is
   * paged at all. */
  sync(): void {
    const sections = this.body.querySelector<HTMLElement>(':scope > .plan-doc__sections');
    const direct = (selector: string): boolean => sections?.querySelector(`:scope > ${selector}`) !== null && sections !== null;
    const compare = sections?.querySelector<HTMLElement>(':scope > .plan-bp__compare') ?? null;
    const comparing = compare !== null;
    // A phase-1 Blueprint is one text, and with none there is nothing to
    // page; What changed? is paged too, but between two versions compared
    // as one text (or that cannot be compared) it is shown whole.
    const paged = sections !== null && !direct('.plan-doc__md') && !direct('.plan-doc__empty') && (compare === null || compare.dataset['paged'] === 'true');
    const opening = direct('.plan-bp__reading') || (compare?.querySelector(':scope > .plan-bp__reading') ?? null) !== null;
    const changes = paged && comparing && !opening ? this.changedChapters(compare) : null;
    const ownHead = !this.partHeads();
    this.body.dataset['comparing'] = String(comparing);
    this.panel.dataset['head'] = ownHead ? 'own' : 'part';
    // A chapter with one of its blocks gives it the card's whole width.
    this.body.dataset['blocks'] = String(this.blocks(this.key));
    const { chapter } = chapterAt(this.key);
    if (comparing) {
      // What changed?: a chapter with none says so, under the comparison.
      this.empty.hidden = changes === null || changes.has(this.key);
      this.empty.textContent = `Nothing in ${chapter.name} changed from version ${compare.dataset['before'] ?? '?'} to version ${compare.dataset['after'] ?? '?'}.`;
      if (this.empty.previousElementSibling !== this.body) this.body.after(this.empty);
    } else {
      this.empty.hidden = !paged || opening || this.has(this.key);
      this.empty.textContent = chapter.empty;
      if (this.empty.nextElementSibling !== this.body) this.body.before(this.empty);
    }
    this.head.hidden = !paged || !ownHead || this.foldedNow;
    // What changed? pages through every chapter: it needs the walk.
    if (comparing && paged && this.foldedNow) {
      this.paged = paged;
      this.changes = changes;
      this.unfold();
      return;
    }
    if (paged !== this.paged || !sameChapters(changes, this.changes)) {
      this.paged = paged;
      this.changes = changes;
      this.paint();
    }
  }

  /** A plan's parts are drawn: read the mounts, and watch them from now
   * on, so a part that redraws by itself is read again. */
  follow(): void {
    this.watch();
    this.sync();
  }

  /** No plan is drawn (the room moved to another one, or let its parts
   * go): stop watching the mounts, put out a spot still lit with its
   * timer, and read the mounts once. `follow` watches them again. */
  rest(): void {
    this.unwatch();
    this.sync();
  }

  /** Stop watching and let the timers go (the page is going away). */
  dispose(): void {
    this.unwatch();
  }

  // ── Drawing ──

  private paint(): void {
    const { chapter, index } = chapterAt(this.key);
    const paged = this.paged;
    const folded = paged && this.foldedNow;
    this.road.hidden = !paged || folded;
    this.foot.hidden = !paged || this.ending || folded;
    this.card.dataset['paged'] = String(paged);
    this.card.dataset['folded'] = String(folded);
    if (paged) this.body.dataset['chapter'] = chapter.key;
    else delete this.body.dataset['chapter'];
    this.panel.dataset['chapter'] = chapter.key;
    this.panel.setAttribute('aria-labelledby', `plan-tab-${chapter.key}`);
    if (paged) this.panel.setAttribute('role', 'tabpanel');
    else this.panel.removeAttribute('role');
    this.panel.hidden = this.ending;
    this.end.hidden = !this.ending;
    this.walk.style.setProperty('--walked', String(index / (CHAPTERS.length - 1)));
    for (const [key, { tab, dot, changed, said }] of this.tabs) {
      const at = chapterAt(key).index;
      // Over the end card no stop is chosen (its panel is hidden): the whole
      // road is walked, and Tab still reaches the road at the last stop.
      const chosen = key === this.key;
      tab.setAttribute('aria-selected', String(chosen && !this.ending));
      tab.tabIndex = chosen ? 0 : -1;
      tab.classList.toggle('is-walked', at < index || this.ending);
      const tone = this.dots.get(key);
      dot.hidden = tone === undefined;
      if (tone === undefined) delete dot.dataset['tone'];
      else dot.dataset['tone'] = tone;
      changed.hidden = this.changes?.has(key) !== true;
      const says = [...(tone === undefined ? [] : ['waits on you']), ...(changed.hidden ? [] : ['has changes'])];
      said.textContent = says.length === 0 ? '' : `, ${says.join(', ')}`;
    }
    this.where.textContent = `${index + 1} of ${CHAPTERS.length} · ${chapter.name}`;
    this.titleNumber.textContent = String(index + 1);
    this.titleName.textContent = chapter.name;
    this.position.textContent = `${index + 1} of ${CHAPTERS.length}`;
    const before = CHAPTERS[index - 1];
    // The first chapter has nowhere to go back to: no Back (as the mock).
    this.backButton.hidden = before === undefined;
    this.backName.textContent = before === undefined ? '' : `: ${before.name}`;
    const after = CHAPTERS[index + 1];
    // Without an end the last stop has no Finish: Back stays.
    this.nextButton.hidden = after === undefined && this.endless;
    this.nextName.textContent = after === undefined ? 'Finish' : `Next: ${after.name}`;
    if (this.ending) this.fillEnd();
    this.sync();
  }

  private fillEnd(): void {
    const version = this.options.version();
    this.endLabel.textContent = version === null ? 'End of the Blueprint' : `End of the Blueprint · version ${version}`;
    // A read draws the rows again: a button of theirs that had the focus
    // passes it to its twin, or to the card when its row went.
    keepingFocus(this.endRows, () => {
      this.endRows.replaceChildren();
      this.options.endRows(this.endRows);
    }, () => this.end);
  }

  /** Slide the card on: the chapter, or the end card, moves in. */
  private slide(way: 'next' | 'back' | null): void {
    this.card.classList.remove(SLIDE.next, SLIDE.back);
    if (way === null) return;
    void this.card.offsetWidth;
    this.card.classList.add(SLIDE[way]);
  }

  private slideTo(key: ChapterKey): 'next' | 'back' | null {
    const from = chapterAt(this.key).index;
    const to = chapterAt(key).index;
    return to > from ? 'next' : to < from || this.ending ? 'back' : null;
  }

  private focusHeading(): void {
    this.heading().focus({ preventScroll: true });
  }

  /** The chapter's heading: How it works' and the build plan's own when
   * their part draws them (they carry Expand on their line), else the
   * card's. */
  private heading(): HTMLElement {
    if (this.key === 'flow' || this.key === 'build') {
      const own = this.partHeading(this.key);
      if (own !== null) {
        if (own.tabIndex < 0 && !own.hasAttribute('tabindex')) own.tabIndex = -1;
        return own;
      }
    }
    return this.title;
  }

  /** The part's own heading for How it works or the build plan, while its
   * mount is drawn; null otherwise. */
  private partHeading(key: 'flow' | 'build'): HTMLElement | null {
    const mount = this.body.querySelector<HTMLElement>(key === 'flow' ? ':scope > .plan-doc__flow' : ':scope > .plan-doc__build');
    if (mount === null || mount.hidden) return null;
    return mount.querySelector<HTMLElement>(key === 'flow' ? '.plan-flow__heading' : '.plan-waves__title');
  }

  /** The chapter on screen is drawn by a part with its own heading. */
  private partHeads(): boolean {
    return (this.key === 'flow' || this.key === 'build') && this.partHeading(this.key) !== null;
  }

  /** The chapters What changed? has a change in: its parts and lines each
   * name their block. */
  private changedChapters(compare: HTMLElement): ReadonlySet<ChapterKey> {
    const keys = new Set<ChapterKey>();
    for (const part of compare.querySelectorAll<HTMLElement>('[data-block]')) {
      const key = chapterOfChange(part.dataset['block']!);
      if (key !== null) keys.add(key);
    }
    return keys;
  }

  /** `key`'s chapter has something to show in the version on screen. */
  private has(key: ChapterKey): boolean {
    const shown = (selector: string): boolean => {
      const node = this.body.querySelector<HTMLElement>(selector);
      return node !== null && !node.hidden;
    };
    if (key === 'flow' && (shown(':scope > .plan-doc__flow') || shown(':scope > .plan-doc__left'))) return true;
    if (key === 'build' && shown(':scope > .plan-doc__build')) return true;
    return this.blocks(key) > 0;
  }

  /** How many of a chapter's blocks the sections draw. */
  private blocks(key: ChapterKey): number {
    return chapterAt(key).chapter.blocks.filter((block) => this.body.querySelector(`:scope > .plan-doc__sections > .plan-bp__block[data-block="${block}"]`) !== null).length;
  }

  private watch(): void {
    if (this.watcher === null || this.watching) return;
    this.watching = true;
    this.watcher.observe(this.body, { childList: true, attributes: true, attributeFilter: ['hidden'], subtree: false });
    for (const child of this.body.children) {
      this.watcher.observe(child, { childList: true, attributes: true, attributeFilter: ['hidden'], subtree: false });
    }
  }

  private unwatch(): void {
    this.watcher?.disconnect();
    this.watching = false;
    for (const [timer, lit] of this.flashTimers) {
      clearTimeout(timer);
      lit.classList.remove('plan-chapter__flash');
    }
    this.flashTimers.clear();
  }

  private onKey(event: KeyboardEvent): void {
    const tab = (event.target as Element | null)?.closest<HTMLElement>('[role="tab"][data-chapter]');
    if (tab === null || tab === undefined) return;
    const { index } = chapterAt(tab.dataset['chapter'] as ChapterKey);
    let to: number | null = null;
    if (event.key === 'ArrowRight') to = (index + 1) % CHAPTERS.length;
    else if (event.key === 'ArrowLeft') to = (index - 1 + CHAPTERS.length) % CHAPTERS.length;
    else if (event.key === 'Home') to = 0;
    else if (event.key === 'End') to = CHAPTERS.length - 1;
    if (to === null) return;
    event.preventDefault();
    const key = CHAPTERS[to]!.key;
    this.show(key, { focus: 'tab', slide: this.slideTo(key) });
  }
}
