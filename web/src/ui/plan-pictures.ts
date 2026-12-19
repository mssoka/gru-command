/**
 * Margo's pictures on the Plan room page (#693 phase 5, docs/PLAN-ROOM.md
 * "Pictures"): one picture, or a flip-through of two to six, on a card,
 * under an option, under a Blueprint section or under her reply, and a
 * large view.
 *
 * What is shown can never run or reach the network, even if GC's own check
 * of a drawing had a hole. A drawing is shown as an `<img>` (where an SVG
 * runs no script and loads nothing) from a `blob:` URL of its own, revoked
 * as soon as the image has loaded or failed: the bytes are cached, not the
 * URL, and each image element (and the large view's) gets its own. The URL
 * is dead before the owner could open it in a tab, drag it out or call
 * `window.open`, and an opened page cannot run the drawing's script at the
 * board's origin or in an opaque one. A still or a clip keeps its own
 * object URL (see `SHOWN_FROM_BLOB`), shown as an `<img>` or as a `<video>`
 * with its controls, muted, that never starts by itself.
 *
 * A screen reader gets Margo's title as the image's name, and as its
 * description her words and the drawing's own words in reading order, as
 * GC worked them out. Nothing moves unless the owner asks: a flip-through
 * plays only from its Play button, and under reduced motion it changes
 * pictures without a fade.
 *
 * A drawing is fetched in the page's theme and again when the theme
 * changes. Refs are pinned (`key@version`), so a figure for the same refs
 * shows the same pictures for good: the shelf keeps each figure by its
 * place and refs and hands the same element back when the page draws
 * again, which keeps its place in a flip-through and its loaded images.
 */

import { DRAWING_LARGE_WIDTH, DRAWING_SHOWN_WIDTH } from '../../../src/plans/drawing.js';
import { findPicture } from '../../../src/plans/pictures.js';
import { PLAN_PICTURE_REACTION_TEXT, type PlanNote } from '../../../src/plans/notes.js';
import { PlanClientError, type PlanNoteJson, type PlanNoteOnInputJson, type PlanPictureJson, type PlanPictureTheme } from '../lib/plan-client.js';
import { noteRefusal } from '../lib/plan-notes.js';
import { el } from './dom.js';
import { openModal, type ModalHandle } from './modal.js';
import '../styles/plan-pictures.css';

/** The large view draws a picture half as large again as it is drawn, up
 * to `DRAWING_LARGE_WIDTH`. */
const LARGE_SCALE = 1.5;

/** A flip-through playing moves on this often. */
export const PICTURE_PLAY_MS = 2_600;

export interface PictureShelfOptions {
  /** The plan's pictures now, every version (the view's `pictures`). */
  readonly pictures: (planId: string) => readonly PlanPictureJson[];
  /** One version's bytes, as GC serves them (`PlanClient.picture`). */
  readonly load: (planId: string, key: string, version: number, theme: PlanPictureTheme) => Promise<Blob>;
  /** The document the figures go in; the page's own by default. */
  readonly doc?: Document;
  /** The owner's notes on the plan, to show pins and reactions on a
   * picture (the latest view's notes). Without it none are shown. */
  readonly notes?: (planId: string) => readonly PlanNoteJson[];
  /** Put a picture reaction in the owner's tray (no turn). */
  readonly addPictureNote?: (planId: string, text: string, on: PlanNoteOnInputJson) => Promise<void>;
  /** Whether reactions are offered on a picture at this place (not on a
   * card, not on an archived plan or an earlier version). */
  readonly canReact?: (planId: string, place: string) => boolean;
  /** The latest Blueprint revision a picture note goes on. */
  readonly revision?: (planId: string) => number;
  /** Bring a note into view in the tray (a pin marker pressed). */
  readonly showNote?: (planId: string, noteId: string) => void;
  /** Why reactions are off for this picture, in the owner's words (an
   * archived plan, say), when `canReact` says no. */
  readonly reactOffWords?: (planId: string, place: string, picture: PlanPictureJson) => string;
}

/** Where a figure is shown: a card, an option, a section or a reply. Two
 * places never share an element. */
export interface PictureFigureOptions {
  readonly planId: string;
  readonly place: string;
  readonly refs: readonly string[];
  /** What the figure is of, for the large view's title and the
   * flip-through's name ("Option: A list"); Margo's title when absent. */
  readonly label?: string;
}

/** An option's picture on a card (web/src/ui/plan-deck.ts): the picture,
 * which goes inside the option's own button so the whole tile picks it,
 * the Larger button, which goes beside it (a button never holds another),
 * and the words that describe it, for the option's `aria-describedby`. */
export interface PictureTile {
  readonly picture: HTMLElement;
  readonly larger: HTMLButtonElement;
  readonly describedBy: string;
}

type Loaded = { readonly blob: Blob } | { readonly error: string; readonly code: string; readonly status: number | null };

interface ReactionUi {
  readonly area: HTMLElement;
  readonly off: HTMLElement;
  readonly group: HTMLElement;
  readonly like: HTMLButtonElement;
  readonly not: HTMLButtonElement;
  readonly change: HTMLButtonElement;
  readonly pinBox: HTMLElement;
  readonly hint: HTMLElement;
  readonly input: HTMLTextAreaElement;
  readonly acts: HTMLElement;
  readonly add: HTMLButtonElement;
  readonly cancel: HTMLButtonElement;
  readonly status: HTMLElement;
  readonly error: HTMLElement;
}

/** What the owner reads when a picture cannot be shown: no keys, versions,
 * paths, HTTP status or browser text. */
function failureText(loaded: { readonly code: string; readonly status: number | null }): string {
  if (loaded.code === 'picture_gone' || loaded.status === 410) return 'This picture is gone from the plan.';
  if (loaded.code === 'plan_unreachable') return 'GC did not answer. Check the connection and try again.';
  return 'This picture could not be shown.';
}

/**
 * The types a picture from a file may have, each kept as a Blob with its
 * type fixed to the picture's own (GC took each by its magic number), so a
 * browser never sniffs one as a page. Opened as a page, each is shown by
 * the browser's own viewer, which runs nothing of the file and loads no
 * links: PNG, JPEG, GIF and WebP are images the browser decodes and draws
 * (an animated GIF or WebP only moves its frames); WebM and MP4 are media
 * the browser's own player plays, with no script and no links. SVG is not
 * among them: a drawing's blob URL is revoked on load or error instead.
 */
const SHOWN_FROM_BLOB: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'video/webm', 'video/mp4']);

/** The Blob a picture is shown from, its type fixed here, or why it cannot
 * be: a drawing must be SVG, a still or a clip one of the six types. */
async function shownBlob(picture: PlanPictureJson, blob: Blob): Promise<Blob> {
  const sent = blob.type.split(';')[0]!.trim().toLowerCase();
  if (picture.kind === 'drawing') {
    if (sent !== 'image/svg+xml') throw new Error(`GC sent a drawing as "${sent}".`);
    return new Blob([blob], { type: 'image/svg+xml' });
  }
  if (!SHOWN_FROM_BLOB.has(picture.mediaType) || sent !== picture.mediaType) {
    throw new Error(`GC sent a ${picture.kind} of type "${picture.mediaType}" as "${sent}".`);
  }
  return new Blob([blob], { type: picture.mediaType });
}

function reducedMotion(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** What a screen reader hears after the name: her words, then the
 * drawing's own. */
export function pictureDescription(picture: Pick<PlanPictureJson, 'description' | 'reads'>): string {
  const reads = picture.reads.filter((line) => line.trim() !== '');
  return reads.length === 0 ? picture.description : `${picture.description} The screen says: ${reads.join('. ')}.`;
}

let shelves = 0;

export class PlanPictureShelf {
  private readonly doc: Document;
  private readonly uid = (shelves += 1);
  private readonly urls = new Map<string, Promise<Loaded>>();
  private readonly figures = new Map<string, PictureFigure>();
  private readonly observer: MutationObserver | null;
  private readonly view: Window | null;
  private theme: PlanPictureTheme;
  private disposed = false;

  constructor(readonly options: PictureShelfOptions) {
    this.doc = options.doc ?? document;
    this.view = this.doc.defaultView;
    this.theme = this.readTheme();
    const View = this.doc.defaultView?.MutationObserver;
    this.observer = View === undefined ? null : new View(() => this.themeMaybeChanged());
    this.observer?.observe(this.doc.documentElement, { attributes: true, attributeFilter: ['class'] });
    this.view?.addEventListener('online', this.onOnline);
  }

  /** Back online: a failed picture tries again. */
  private readonly onOnline = (): void => {
    if (this.disposed) return;
    for (const figure of this.figures.values()) figure.refresh();
  };

  /** The figure for `refs` at `place`: the same element as last time for
   * the same refs, so a redraw of the page keeps it as it was. */
  figure(options: PictureFigureOptions): HTMLElement {
    return this.held(options, false).root;
  }

  /** An option's picture as one part of its tile: the first picture, with
   * a Larger button that flips through all of them. */
  tile(options: PictureFigureOptions): PictureTile {
    const figure = this.held(options, true);
    return { picture: figure.root, larger: figure.larger, describedBy: figure.describedBy };
  }

  private held(options: PictureFigureOptions, tile: boolean): PictureFigure {
    if (this.disposed) throw new Error('PlanPictureShelf.figure: the shelf was disposed');
    const id = `${options.planId}\n${options.place}\n${options.refs.join(',')}${tile ? '\ntile' : ''}`;
    let figure = this.figures.get(id);
    if (figure === undefined) {
      figure = new PictureFigure(this, options, `plan-fig-${this.uid}-${this.figures.size + 1}`, tile);
      this.figures.set(id, figure);
    }
    figure.refresh();
    return figure;
  }

  /** Draw every figure again: a plan read brought new notes or pins. */
  refreshAll(): void {
    if (this.disposed) return;
    for (const figure of this.figures.values()) figure.refresh();
  }

  /** Forget the figures of every plan but `planId` (the page moved on). */
  keepOnly(planId: string): void {
    for (const [id, figure] of this.figures) {
      if (!id.startsWith(`${planId}\n`)) {
        figure.stop();
        this.figures.delete(id);
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    this.view?.removeEventListener('online', this.onOnline);
    this.observer?.disconnect();
    for (const figure of this.figures.values()) figure.stop();
    this.figures.clear();
    this.urls.clear();
  }

  get document(): Document {
    return this.doc;
  }

  pictureOf(planId: string, ref: string): PlanPictureJson | undefined {
    return findPicture(this.options.pictures(planId), ref);
  }

  private urlKey(planId: string, picture: PlanPictureJson): string {
    const theme = picture.kind === 'drawing' ? this.theme : 'light';
    return `${planId}\n${picture.key}@${picture.version}\n${picture.kind === 'drawing' ? theme : 'file'}`;
  }

  /** Forget a failed or stale load, so the next paint fetches it again. */
  forget(planId: string, picture: PlanPictureJson): void {
    this.urls.delete(this.urlKey(planId, picture));
  }

  /** The Blob for a picture as the page shows it now. Never rejects. */
  load(planId: string, picture: PlanPictureJson): Promise<Loaded> {
    const theme = picture.kind === 'drawing' ? this.theme : 'light';
    const id = this.urlKey(planId, picture);
    let loaded = this.urls.get(id);
    if (loaded === undefined) {
      loaded = this.options.load(planId, picture.key, picture.version, theme)
        .then((blob) => shownBlob(picture, blob))
        .then(
          (blob): Loaded => {
            if (!this.disposed) return { blob };
            return { error: 'The page moved on.', code: 'disposed', status: null };
          },
          (error: unknown): Loaded => {
            if (error instanceof PlanClientError) return { error: error.message, code: error.code, status: error.status };
            return { error: error instanceof Error ? error.message : String(error), code: 'picture_failed', status: null };
          },
        );
      // A failure is not kept: the next draw tries again.
      void loaded.then((result) => {
        if ('error' in result) this.urls.delete(id);
      });
      this.urls.set(id, loaded);
    }
    return loaded;
  }

  /** The theme drawings are fetched in now. */
  get themeNow(): PlanPictureTheme {
    return this.theme;
  }

  private readTheme(): PlanPictureTheme {
    return this.doc.documentElement.classList.contains('dark') ? 'dark' : 'light';
  }

  private themeMaybeChanged(): void {
    const theme = this.readTheme();
    if (theme === this.theme) return;
    this.theme = theme;
    for (const figure of this.figures.values()) figure.refresh();
  }
}

/** One figure: a picture, or a flip-through, with its large view. In a
 * tile only the picture and the Larger button: the option's own button
 * names it and picks it, and the large view flips through. */
class PictureFigure {
  readonly root: HTMLElement;
  readonly larger: HTMLButtonElement;
  private readonly stage: HTMLElement;
  private readonly caption: HTMLElement;
  private readonly title: HTMLElement;
  private readonly count: HTMLElement;
  private readonly description: HTMLElement;
  private readonly status: HTMLElement;
  private readonly back: HTMLButtonElement | null = null;
  private readonly next: HTMLButtonElement | null = null;
  private readonly play: HTMLButtonElement | null = null;
  private index = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;
  /** Bumped by every paint of a stage: a load that resolves late paints
   * nothing. */
  private readonly painted = new Map<HTMLElement, number>();
  /** Each stage's current object URL and how to release it. */
  private readonly media = new Map<HTMLElement, { readonly cleanup: () => void }>();
  private large: { readonly modal: ModalHandle; readonly paint: () => void } | null = null;
  private largeStage: HTMLElement | null = null;
  private reactionArea: HTMLElement | null = null;
  private resizeObserver: ResizeObserver | null = null;
  /** A decision board's picture waits to be fetched until it is on screen
   * (#745 review): the load that waits, and what watches for it. */
  private seen = false;
  private waiting: (() => void) | null = null;
  private seenObserver: IntersectionObserver | null = null;
  private reactionUi: ReactionUi | null = null;
  /** A spot being placed in the large view, before it is added as a note. */
  private pinPreview: { readonly x: number; readonly y: number } | null = null;
  private pinCursor: { readonly x: number; readonly y: number } | null = null;
  private reactionKey = '';
  private pinMode = false;
  private pendingSpot: { readonly x: number; readonly y: number } | null = null;
  private reactionText = '';
  private reactionStatus = '';
  private reactionError = '';
  private reactionBusy = false;

  constructor(private readonly shelf: PlanPictureShelf, private readonly options: PictureFigureOptions, private readonly id: string, private readonly tile = false) {
    const several = options.refs.length > 1;
    this.description = el('span', 'plan-fig__desc');
    this.description.id = `${id}-desc`;
    this.description.hidden = true;
    if (tile) {
      // Inside a button: phrasing content only, and nothing read twice (the
      // button's description is the picture's words).
      this.root = el('span', 'plan-fig plan-fig--tile');
      this.stage = el('span', 'plan-fig__stage');
      this.stage.setAttribute('aria-hidden', 'true');
    } else {
      this.root = el('figure', several ? 'plan-fig plan-fig--flip' : 'plan-fig');
      this.stage = el('div', 'plan-fig__stage');
    }
    const ResizeObserverCtor = this.shelf.document.defaultView?.ResizeObserver;
    this.resizeObserver = ResizeObserverCtor === undefined || ResizeObserverCtor === null
      ? null
      : new ResizeObserverCtor(() => this.refreshPinPositions());
    this.resizeObserver?.observe(this.stage);
    this.root.dataset['place'] = options.place;
    this.root.dataset['refs'] = options.refs.join(',');
    this.title = el('span', 'plan-fig__title');
    // The image carries the title as its name: read once, not twice.
    this.title.setAttribute('aria-hidden', 'true');
    this.count = el('span', 'lbl plan-fig__count');
    this.count.setAttribute('aria-hidden', 'true');
    this.caption = el('figcaption', 'plan-fig__cap');
    this.caption.append(this.title, this.count);
    this.status = el('span', 'plan-fig__status');
    this.status.setAttribute('role', 'status');
    // Plain words, owned here for every place a picture shows (a board, a
    // question card, Research, chat): a tile says how many pictures the
    // large view flips through; a figure's bar has its own "1 of 3".
    const count = `${options.refs.length} ${options.refs.length === 1 ? 'picture' : 'pictures'}`;
    this.larger = this.button('plan-fig__btn plan-fig__btn--large', tile ? `See larger · ${count}` : 'See larger', () => this.openLarge());
    if (tile) {
      this.larger.setAttribute('aria-label', `See larger: ${options.label ?? 'the picture'}, ${count}`);
      this.root.append(this.stage, this.description);
      return;
    }
    const bar = el('div', 'plan-fig__bar');
    if (several) {
      const group = el('div', 'plan-fig__flip');
      group.setAttribute('role', 'group');
      group.setAttribute('aria-label', `${options.label ?? 'Pictures'}: ${options.refs.length} pictures`);
      this.back = this.button('plan-fig__btn', '‹ Back', () => this.go(this.index - 1, true));
      this.next = this.button('plan-fig__btn', 'Next ›', () => this.go(this.index + 1, true));
      this.play = this.button('plan-fig__btn plan-fig__btn--play', 'Play', () => this.togglePlay());
      group.append(this.back, this.play, this.next);
      bar.append(group);
      this.root.addEventListener('keydown', (event) => {
        if (event.target instanceof HTMLVideoElement) return;
        if (event.key === 'ArrowLeft') this.go(this.index - 1, true);
        else if (event.key === 'ArrowRight') this.go(this.index + 1, true);
        else return;
        event.preventDefault();
      });
    }
    bar.append(this.larger);
    this.root.append(this.stage, this.caption, bar, this.status, this.description);
  }

  get describedBy(): string {
    return this.description.id;
  }

  /** Paint what is current: after a redraw of the page or a theme change. */
  refresh(): void {
    if (this.stopped) return;
    this.paint(this.stage, this.description, false);
    this.large?.paint();
  }

  stop(): void {
    this.stopped = true;
    this.seenObserver?.disconnect();
    this.seenObserver = null;
    this.waiting = null;
    this.stopPlay();
    this.large?.modal.close();
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    for (const stage of [...this.media.keys()]) this.release(stage);
  }

  /** Keep every figure's pins over its picture's drawn area after any size
   * change: viewport resize, rotation, zoom or a theme/font change. */
  private refreshPinPositions(): void {
    if (this.stopped) return;
    for (const stage of [this.stage, this.largeStage]) {
      if (stage === null || !stage.isConnected) continue;
      const media = stage.querySelector('img, video');
      if (media !== null) this.placePins(stage, media);
    }
  }

  /** Release a stage's object URL (and image listeners) before it changes. */
  private release(stage: HTMLElement): void {
    const held = this.media.get(stage);
    if (held === undefined) return;
    this.media.delete(stage);
    held.cleanup();
  }

  private button(className: string, text: string, onClick: () => void): HTMLButtonElement {
    const node = el('button', className, text);
    node.type = 'button';
    node.addEventListener('click', onClick);
    return node;
  }

  private go(index: number, byHand: boolean): void {
    const last = this.options.refs.length - 1;
    const to = Math.max(0, Math.min(last, index));
    if (byHand) this.stopPlay();
    if (to === this.index) return;
    this.index = to;
    this.refresh();
    const picture = this.shelf.pictureOf(this.options.planId, this.options.refs[to] ?? '');
    this.status.textContent = `Picture ${to + 1} of ${last + 1}${picture === undefined ? '' : `: ${picture.title}`}`;
    // Play reached the last picture: stop at once, not on the next tick.
    if (this.timer !== null && to === last) this.stopPlay();
  }

  private togglePlay(): void {
    if (this.timer !== null) {
      this.stopPlay();
      return;
    }
    if (this.index === this.options.refs.length - 1) this.go(0, false);
    this.play!.textContent = 'Pause';
    this.play!.setAttribute('aria-pressed', 'true');
    this.timer = setInterval(() => {
      if (!this.root.isConnected || this.index >= this.options.refs.length - 1) {
        this.stopPlay();
        return;
      }
      this.go(this.index + 1, false);
    }, PICTURE_PLAY_MS);
  }

  private stopPlay(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    if (this.play !== null) {
      this.play.textContent = 'Play';
      this.play.setAttribute('aria-pressed', 'false');
    }
  }

  /** Move focus to a real control when the focused Back/Next becomes
   * disabled, so the figure keeps the keyboard and its arrow keys. */
  private keepFocus(active: Element | null, button: HTMLButtonElement, other: HTMLButtonElement | null): void {
    if (active !== button || !button.disabled) return;
    const candidates = [other, this.play, this.larger];
    for (const candidate of candidates) {
      if (candidate !== null && !candidate.disabled && candidate.isConnected) {
        candidate.focus();
        return;
      }
    }
  }

  /** Draw the current picture into `stage`, its words into `description`. */
  private paint(stage: HTMLElement, description: HTMLElement, large: boolean): void {
    const { planId, refs } = this.options;
    const ref = refs[this.index] ?? '';
    const picture = this.shelf.pictureOf(planId, ref);
    const total = refs.length;
    const active = this.shelf.document.activeElement;
    this.count.textContent = total > 1 ? `${this.index + 1} of ${total}` : '';
    if (this.back !== null) this.back.disabled = this.index === 0;
    if (this.next !== null) this.next.disabled = this.index === total - 1;
    if (this.back !== null) this.keepFocus(active, this.back, this.next);
    if (this.next !== null) this.keepFocus(active, this.next, this.back);
    if (picture === undefined) {
      this.title.textContent = '';
      description.textContent = '';
      stage.dataset['shown'] = 'gone';
      this.release(stage);
      stage.replaceChildren(el('p', 'plan-fig__gone', 'This picture is not in the plan any more.'));
      stage.style.removeProperty('aspect-ratio');
      return;
    }
    this.title.textContent = picture.title;
    // In a tile nothing else names the picture: its title leads.
    description.textContent = this.tile && !large ? `${picture.title}. ${pictureDescription(picture)}` : pictureDescription(picture);
    // Already showing it, in this theme: a redraw of the page changes nothing
    // about the picture, but its notes' pins may have changed.
    const shownAs = `${ref}|${picture.kind === 'drawing' ? this.shelf.themeNow : 'file'}`;
    if (stage.dataset['shown'] === shownAs) {
      this.decorateStage(stage, picture, large);
      return;
    }
    const flipped = stage.dataset['shown'] !== undefined && stage.dataset['shown'].split('|')[0] !== ref;
    stage.dataset['shown'] = shownAs;
    const token = (this.painted.get(stage) ?? 0) + 1;
    this.painted.set(stage, token);
    if (this.tile && !large) {
      const natural = picture.width !== null && picture.height !== null ? picture.width / picture.height : 4 / 3;
      const ratio = picture.width !== null && picture.height !== null ? Math.min(2, Math.max(0.4, natural)) : 4 / 3;
      stage.style.aspectRatio = String(ratio);
      stage.dataset['fit'] = picture.width !== null && picture.height !== null && ratio !== natural ? 'cover' : 'contain';
    } else {
      if (picture.width !== null && picture.height !== null) stage.style.aspectRatio = `${picture.width} / ${picture.height}`;
      else stage.style.removeProperty('aspect-ratio');
      delete stage.dataset['fit'];
    }
    // Beside the plan a drawing is never drawn wider than it is (GC's
    // checks count on it); the large view gives it up to the screen.
    // A tall one is held to the screen's height, and narrows with it.
    if (picture.width !== null && picture.height !== null && !large) {
      stage.style.maxWidth = `min(100%, ${picture.width}px, ${DRAWING_SHOWN_WIDTH}px, calc(85vh * ${(picture.width / picture.height).toFixed(4)}))`;
    } else if (picture.width !== null && !large) stage.style.maxWidth = `min(100%, ${picture.width}px, ${DRAWING_SHOWN_WIDTH}px)`;
    else if (picture.width !== null) stage.style.maxWidth = `min(100%, ${Math.round(picture.width * LARGE_SCALE)}px, ${DRAWING_LARGE_WIDTH}px)`;
    else stage.style.removeProperty('max-width');
    stage.dataset['kind'] = picture.kind;
    if (flipped) {
      this.release(stage);
      stage.replaceChildren();
    }
    const shown = picture.kind === 'clip' ? this.clip(picture, description.id, large) : this.still(picture, description.id, large);
    this.whenOnScreen(large, () => void this.shelf.load(planId, picture).then((loaded) => {
      if (token !== this.painted.get(stage)) return;
      if ('error' in loaded) {
        this.showFailure(stage, description, large, picture, loaded);
        return;
      }
      // Each element gets its own URL: an image's is revoked as soon as it
      // has loaded (or failed), so an opened address is already dead. A
      // clip keeps its URL until the stage changes or closes.
      this.release(stage);
      const url = URL.createObjectURL(loaded.blob);
      let revoked = false;
      const revokeUrl = (): void => {
        if (revoked) return;
        revoked = true;
        URL.revokeObjectURL(url);
      };
      const cleanup = (): void => {
        shown.node.removeEventListener('load', revokeUrl);
        shown.node.removeEventListener('error', revokeUrl);
        revokeUrl();
      };
      if (shown.node.tagName === 'IMG') {
        shown.node.addEventListener('load', revokeUrl);
        shown.node.addEventListener('error', revokeUrl);
      }
      this.media.set(stage, { cleanup });
      shown.set(url);
      // The old picture stays until the new one is here: no blank between.
      stage.replaceChildren(shown.node);
      this.decorateStage(stage, picture, large, shown.node);
      shown.node.addEventListener('load', () => this.placePins(stage, shown.node));
      shown.node.addEventListener('loadedmetadata', () => this.placePins(stage, shown.node));
      // Moving only when the owner flips, and never through transparency.
      if (flipped && !reducedMotion()) shown.node.classList.add('plan-fig__in');
    }));
  }

  /** Runs a decision board's picture load once the figure is on screen or
   * near it (#745 review): a phone shows one option at a time and a folded
   * FOR YOU row shows none, so the other options' files are fetched only
   * when they are shown. GC keeps no smaller copy of a still (it reads no
   * image formats), so the file that is fetched is the file itself. Any
   * other figure, the large view, and a page without IntersectionObserver
   * load at once. */
  private whenOnScreen(large: boolean, go: () => void): void {
    const ObserverClass = this.shelf.document.defaultView?.IntersectionObserver;
    if (large || this.seen || !this.options.place.startsWith('board:') || ObserverClass === undefined) {
      go();
      return;
    }
    this.waiting = go;
    if (this.seenObserver !== null) return;
    this.seenObserver = new ObserverClass((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      this.seen = true;
      this.seenObserver?.disconnect();
      this.seenObserver = null;
      const run = this.waiting;
      this.waiting = null;
      run?.();
    }, { rootMargin: '200px' });
    this.seenObserver.observe(this.root);
  }

  /** Pins of this picture version's spot notes, drawn over the picture;
   * never inside a card tile or a card's picture. */
  private decorateStage(stage: HTMLElement, picture: PlanPictureJson, large: boolean, mediaEl?: Element): void {
    if (this.tile && !large) return;
    const planId = this.options.planId;
    const place = this.options.place;
    if (place.startsWith('card:') || place.startsWith('option:')) return;
    this.resizeObserver?.observe(stage);
    const mediaForObserver = mediaEl ?? stage.querySelector('img, video') ?? undefined;
    if (mediaForObserver !== undefined) this.resizeObserver?.observe(mediaForObserver);
    const notes = (this.shelf.options.notes?.(planId) ?? []).filter((note) =>
      note.on.part === 'picture' && note.on.key === picture.key && note.on.picture?.version === picture.version && note.on.picture.spot !== null);
    const preview = this.pinPreview;
    if (notes.length === 0 && preview === null) {
      stage.querySelector('.plan-fig__pins')?.remove();
      return;
    }
    let layer = stage.querySelector<HTMLElement>('.plan-fig__pins');
    if (layer === null) {
      layer = el('div', 'plan-fig__pins');
      stage.append(layer);
    }
    layer.replaceChildren();
    for (const note of notes) {
      const spot = note.on.picture?.spot;
      if (spot === null || spot === undefined) continue;
      const button = el('button', `plan-fig__pin plan-fig__pin--${note.on.picture?.reaction ?? 'change'}`);
      button.type = 'button';
      button.dataset['spot'] = String(spot.number);
      button.dataset['note'] = note.id;
      button.style.left = `${spot.x * 100}%`;
      button.style.top = `${spot.y * 100}%`;
      button.textContent = String(spot.number);
      const label = `Spot ${spot.number}: ${note.text}`;
      button.setAttribute('aria-label', label);
      button.title = label;
      button.addEventListener('click', (event) => {
        event.stopPropagation();
        const show = (): void => { this.shelf.options.showNote?.(planId, note.id); };
        if (this.large !== null) {
          this.large.modal.close();
          show();
        } else show();
      });
      layer.append(button);
    }
    if (preview !== null) {
      // Before it is added GC has not numbered it: a crosshair, never a
      // guessed number that a withdraw or refusal would make wrong.
      const node = el('span', 'plan-fig__pin plan-fig__pin--preview');
      node.setAttribute('aria-hidden', 'true');
      node.textContent = '+';
      node.style.left = `${preview.x * 100}%`;
      node.style.top = `${preview.y * 100}%`;
      layer.append(node);
    }
    const media = mediaForObserver;
    if (media !== undefined) this.placePins(stage, media);
  }

  /** The picture's own drawn area within its stage, never its letterbox:
   * fractions are of the picture, as the owner sees it. */
  private contentBox(stage: HTMLElement, mediaEl: Element): { readonly left: number; readonly top: number; readonly width: number; readonly height: number } | null {
    const stageRect = stage.getBoundingClientRect();
    const mediaRect = mediaEl.getBoundingClientRect();
    if (stageRect.width === 0 || stageRect.height === 0 || mediaRect.width === 0 || mediaRect.height === 0) return null;
    let naturalWidth = 0;
    let naturalHeight = 0;
    if (mediaEl instanceof HTMLImageElement) {
      naturalWidth = mediaEl.naturalWidth;
      naturalHeight = mediaEl.naturalHeight;
    } else if (mediaEl instanceof HTMLVideoElement) {
      naturalWidth = mediaEl.videoWidth;
      naturalHeight = mediaEl.videoHeight;
    }
    let left = mediaRect.left - stageRect.left;
    let top = mediaRect.top - stageRect.top;
    let width = mediaRect.width;
    let height = mediaRect.height;
    const style = this.shelf.document.defaultView?.getComputedStyle(mediaEl);
    if (naturalWidth > 0 && naturalHeight > 0 && style?.objectFit === 'contain') {
      const scale = Math.min(width / naturalWidth, height / naturalHeight);
      const drawnWidth = naturalWidth * scale;
      const drawnHeight = naturalHeight * scale;
      left += (width - drawnWidth) / 2;
      top += (height - drawnHeight) / 2;
      width = drawnWidth;
      height = drawnHeight;
    }
    return { left, top, width, height };
  }

  /** Keep the pin layer over the picture's own drawn area. */
  private placePins(stage: HTMLElement, mediaEl: Element): void {
    const layer = stage.querySelector<HTMLElement>('.plan-fig__pins');
    if (layer === null) return;
    const box = this.contentBox(stage, mediaEl);
    if (box === null) return;
    layer.style.left = `${box.left}px`;
    layer.style.top = `${box.top}px`;
    layer.style.width = `${box.width}px`;
    layer.style.height = `${box.height}px`;
  }

  /** The spot under a click on the picture, as fractions of its drawn
   * content, or null when there is no picture showing yet. */
  private spotAt(stage: HTMLElement, mediaEl: Element | null, clientX: number, clientY: number): { readonly x: number; readonly y: number } | null {
    if (mediaEl === null) return null;
    const box = this.contentBox(stage, mediaEl);
    if (box === null) return null;
    const stageRect = stage.getBoundingClientRect();
    const left = stageRect.left + box.left;
    const top = stageRect.top + box.top;
    const x = Math.min(1, Math.max(0, (clientX - left) / box.width));
    const y = Math.min(1, Math.max(0, (clientY - top) / box.height));
    return { x: Number(x.toFixed(4)), y: Number(y.toFixed(4)) };
  }

  private pictureNotes(picture: PlanPictureJson): readonly PlanNote[] {
    return (this.shelf.options.notes?.(this.options.planId) ?? []).filter((note) =>
      note.on.part === 'picture' && note.on.key === picture.key && note.on.picture?.version === picture.version);
  }

  private currentPicture(): PlanPictureJson | undefined {
    return this.shelf.pictureOf(this.options.planId, this.options.refs[this.index] ?? '');
  }

  private setPinStage(stage: HTMLElement | null, on: boolean): void {
    if (stage === null) return;
    if (on) {
      stage.tabIndex = 0;
      stage.setAttribute('role', 'group');
      stage.setAttribute('aria-label', 'Place a spot on the picture: the arrow keys move it, Enter or Space places it');
      stage.classList.add('plan-fig__stage--pinning');
    } else {
      stage.removeAttribute('tabindex');
      stage.removeAttribute('role');
      stage.removeAttribute('aria-label');
      stage.classList.remove('plan-fig__stage--pinning');
    }
  }

  /** The reaction controls are made once per open large view and updated in
   * place: a read of the plan never rebuilds a focused button or the pin
   * textarea, so typing and focus stay where they are. */
  private ensureReactionUi(area: HTMLElement): ReactionUi {
    if (this.reactionUi !== null && this.reactionUi.area === area) return this.reactionUi;
    const off = el('p', 'plan-fig__react-off');
    off.hidden = true;
    const group = el('div', 'plan-fig__react');
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', 'What do you think of this picture?');
    const makeButton = (label: string, className: string): HTMLButtonElement => {
      const node = el('button', `plan-fig__react-btn ${className}`, label);
      node.type = 'button';
      return node;
    };
    const like = makeButton('Yes, like this', 'plan-fig__react-btn--like');
    const not = makeButton('Not this', 'plan-fig__react-btn--not');
    const change = makeButton('Change this part', 'plan-fig__react-btn--change');
    group.append(like, not, change);
    const pinBox = el('div', 'plan-fig__react-pin');
    pinBox.hidden = true;
    const hint = el('p', 'plan-fig__react-hint');
    hint.id = `${this.id}-pin-hint`;
    const input = el('textarea', 'plan-fig__react-pin-input');
    input.rows = 2;
    input.maxLength = 1_000;
    input.setAttribute('aria-label', 'What should change here');
    input.setAttribute('aria-describedby', hint.id);
    input.placeholder = 'What should change at this spot?';
    input.hidden = true;
    input.addEventListener('input', () => {
      this.reactionText = input.value;
      this.syncReactionUi();
    });
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        this.submitPin();
      }
    });
    const acts = el('div', 'plan-fig__react-acts');
    acts.hidden = true;
    const add = el('button', 'pp-btn plan-fig__react-btn--add', 'Add to your notes');
    add.type = 'button';
    const cancel = el('button', 'pp-btn pp-btn--secondary plan-fig__react-cancel', 'Cancel');
    cancel.type = 'button';
    acts.append(add, cancel);
    pinBox.append(hint, input, acts);
    const status = el('p', 'plan-fig__react-status');
    status.setAttribute('role', 'status');
    status.tabIndex = -1;
    status.hidden = true;
    const error = el('p', 'plan-fig__react-error');
    error.setAttribute('role', 'alert');
    error.hidden = true;
    area.replaceChildren(off, group, pinBox, status, error);
    const ui: ReactionUi = { area, off, group, like, not, change, pinBox, hint, input, acts, add, cancel, status, error };
    this.reactionUi = ui;
    like.addEventListener('click', () => { if (!this.reactionBusy && !this.pinMode) void this.runReaction('like', PLAN_PICTURE_REACTION_TEXT.like, null); });
    not.addEventListener('click', () => { if (!this.reactionBusy && !this.pinMode) void this.runReaction('not', PLAN_PICTURE_REACTION_TEXT.not, null); });
    change.addEventListener('click', () => {
      if (this.reactionBusy) return;
      this.pinMode = !this.pinMode;
      this.pendingSpot = null;
      this.pinPreview = this.pinMode ? { x: 0.5, y: 0.5 } : null;
      this.pinCursor = this.pinMode ? { x: 0.5, y: 0.5 } : null;
      this.reactionError = '';
      this.reactionStatus = '';
      const stage = this.largeStage;
      this.setPinStage(stage, this.pinMode);
      const picture = this.currentPicture();
      if (stage !== null && picture !== undefined) {
        const media = stage.querySelector('img, video') ?? undefined;
        this.decorateStage(stage, picture, true, media);
      }
      this.syncReactionUi();
      if (this.pinMode) stage?.focus({ preventScroll: true });
    });
    add.addEventListener('click', () => this.submitPin());
    cancel.addEventListener('click', () => {
      if (this.reactionBusy) return;
      this.cancelPin();
    });
    return ui;
  }

  private cancelPin(): void {
    this.pinMode = false;
    this.pendingSpot = null;
    this.pinCursor = null;
    this.pinPreview = null;
    this.reactionStatus = '';
    this.reactionError = '';
    const stage = this.largeStage;
    this.setPinStage(stage, false);
    const picture = this.currentPicture();
    if (stage !== null && picture !== undefined) {
      const media = stage.querySelector('img, video') ?? undefined;
      this.decorateStage(stage, picture, true, media);
    }
    this.syncReactionUi();
    this.reactionUi?.change.focus({ preventScroll: true });
  }

  private submitPin(): void {
    if (this.reactionBusy || this.pendingSpot === null) return;
    const text = this.reactionText.trim();
    if (text === '') return;
    void this.runReaction('change', text, this.pendingSpot);
  }

  private async runReaction(reaction: 'like' | 'not' | 'change', text: string, spot: { readonly x: number; readonly y: number } | null): Promise<void> {
    if (this.reactionBusy) return;
    const add = this.shelf.options.addPictureNote;
    const picture = this.currentPicture();
    if (add === undefined || picture === undefined) return;
    const planId = this.options.planId;
    this.reactionBusy = true;
    this.reactionError = '';
    this.reactionStatus = 'Adding to your notes…';
    this.syncReactionUi();
    try {
      await add(planId, text, {
        part: 'picture', key: picture.key, quote: null, occurrence: null,
        revision: this.shelf.options.revision?.(planId) ?? 0,
        picture: { version: picture.version, reaction, spot },
      });
      this.reactionBusy = false;
      this.pinMode = false;
      this.pendingSpot = null;
      this.pinCursor = null;
      this.pinPreview = null;
      this.reactionText = '';
      this.reactionError = '';
      this.reactionStatus = 'Added to your notes under the Blueprint.';
      const stage = this.largeStage;
      if (stage !== null && stage.isConnected) {
        this.setPinStage(stage, false);
        this.decorateStage(stage, picture, true, stage.querySelector('img, video') ?? undefined);
      }
      const ui = this.reactionUi;
      if (ui !== null && ui.input.value !== '') ui.input.value = '';
      this.syncReactionUi();
      this.reactionUi?.status.focus({ preventScroll: true });
    } catch (error) {
      this.reactionBusy = false;
      this.reactionStatus = '';
      this.reactionError = noteRefusal(error);
      this.syncReactionUi();
    }
  }

  /** Update the reaction area in place from the current state: never
   * replace its controls, so focus, typing and screen-reader announcements
   * survive a plan read or an action. */
  private syncReactionUi(): void {
    const area = this.reactionArea;
    if (area === null) return;
    const ui = this.reactionUi !== null && this.reactionUi.area === area ? this.reactionUi : this.ensureReactionUi(area);
    const picture = this.currentPicture();
    const add = this.shelf.options.addPictureNote;
    if (picture === undefined || add === undefined) {
      ui.area.hidden = true;
      return;
    }
    ui.area.hidden = false;
    const planId = this.options.planId;
    const place = this.options.place;
    const stateKey = `${picture.key}@${picture.version}`;
    if (this.reactionKey !== stateKey) {
      this.reactionKey = stateKey;
      this.pinMode = false;
      this.pendingSpot = null;
      this.pinCursor = null;
      this.pinPreview = null;
      this.reactionText = '';
      this.reactionStatus = '';
      this.reactionError = '';
      ui.input.value = '';
      this.setPinStage(this.largeStage, false);
      const stage = this.largeStage;
      if (stage !== null && stage.isConnected) {
        this.decorateStage(stage, picture, true, stage.querySelector('img, video') ?? undefined);
      }
    }
    const latest = (this.shelf.options.pictures(planId) ?? [])
      .filter((candidate) => candidate.key === picture.key)
      .reduce((most, candidate) => Math.max(most, candidate.version), 0);
    const cardPlace = place.startsWith('card:') || place.startsWith('option:');
    const oldVersion = picture.version < latest;
    const allowed = !cardPlace && !oldVersion && (this.shelf.options.canReact?.(planId, place) ?? true);
    if (!allowed) {
      const words = cardPlace
        ? 'Picking a picture is your answer on a card. To say more about it, use the card\'s note box.'
        : oldVersion
          ? 'This is an older version of the picture. React on the latest version.'
          : this.shelf.options.reactOffWords?.(planId, place, picture) ?? 'Reactions are for the latest version of a plan being planned.';
      ui.off.textContent = words;
      ui.off.hidden = false;
      ui.group.hidden = true;
      ui.pinBox.hidden = true;
      ui.status.hidden = true;
      ui.error.hidden = true;
      if (this.pinMode || this.pinPreview !== null) {
        this.pinMode = false;
        this.pendingSpot = null;
        this.pinCursor = null;
        this.pinPreview = null;
        this.setPinStage(this.largeStage, false);
        const stage = this.largeStage;
        if (stage !== null && stage.isConnected) {
          this.decorateStage(stage, picture, true, stage.querySelector('img, video') ?? undefined);
        }
      }
      return;
    }
    ui.off.hidden = true;
    ui.group.hidden = false;
    ui.like.removeAttribute('aria-pressed');
    ui.not.removeAttribute('aria-pressed');
    ui.like.setAttribute('aria-disabled', String(this.reactionBusy));
    ui.not.setAttribute('aria-disabled', String(this.reactionBusy));
    ui.change.setAttribute('aria-pressed', String(this.pinMode));
    ui.change.setAttribute('aria-disabled', String(this.reactionBusy));
    ui.pinBox.hidden = !this.pinMode;
    if (this.pinMode) {
      ui.hint.textContent = this.pendingSpot === null
        ? 'Tap or click the picture where it should change, or use the arrow keys and Enter.'
        : 'Now say what should change there.';
      const hasSpot = this.pendingSpot !== null;
      ui.input.hidden = !hasSpot;
      ui.acts.hidden = !hasSpot;
      if (ui.input.value !== this.reactionText) ui.input.value = this.reactionText;
      ui.add.setAttribute('aria-disabled', String(this.reactionBusy || this.reactionText.trim() === ''));
      ui.cancel.setAttribute('aria-disabled', String(this.reactionBusy));
    }
    ui.status.textContent = this.reactionStatus;
    ui.status.hidden = this.reactionStatus === '';
    ui.error.textContent = this.reactionError;
    ui.error.hidden = this.reactionError === '';
  }

  private still(picture: PlanPictureJson, describedBy: string, large: boolean): { readonly node: HTMLElement; set(url: string): void } {
    const image = el('img', 'plan-fig__img');
    image.alt = picture.title;
    image.decoding = 'async';
    image.setAttribute('aria-describedby', describedBy);
    // Beside the plan a picture opens large; in a tile the tile picks.
    if (!large && !this.tile) image.addEventListener('click', () => this.openLarge());
    return { node: image, set: (url) => { image.src = url; } };
  }

  /** A failed stage: plain words, and (outside a tile, where a control
   * cannot sit inside the option's button) a Try again button. */
  private showFailure(stage: HTMLElement, description: HTMLElement, large: boolean, picture: PlanPictureJson, loaded: { readonly code: string; readonly status: number | null }): void {
    stage.dataset['shown'] = 'failed';
    this.release(stage);
    const message = failureText(loaded);
    if (this.tile && !large) {
      stage.replaceChildren(el('span', 'plan-fig__gone', message));
      return;
    }
    const box = el('div', 'plan-fig__failed');
    box.append(el('p', 'plan-fig__gone', message));
    const retry = this.button('plan-fig__btn plan-fig__btn--retry', 'Try again', () => {
      this.shelf.forget(this.options.planId, picture);
      delete stage.dataset['shown'];
      this.paint(stage, description, large);
    });
    box.append(retry);
    stage.replaceChildren(box);
  }

  private clip(picture: PlanPictureJson, describedBy: string, large: boolean): { readonly node: HTMLElement; set(url: string): void } {
    const video = el('video', 'plan-fig__video');
    // In an option's tile the picture sits inside the option's button: the
    // clip is a silent preview there (no controls, no tab stop), and Larger
    // opens the player. Elsewhere, and in the large view, it has controls.
    const interactive = large || !this.tile;
    video.controls = interactive;
    video.muted = true;
    video.autoplay = false;
    video.playsInline = true;
    video.preload = 'metadata';
    if (interactive) {
      video.setAttribute('aria-label', picture.title);
      video.setAttribute('aria-describedby', describedBy);
    } else {
      video.tabIndex = -1;
      video.setAttribute('aria-hidden', 'true');
    }
    return { node: video, set: (url) => { video.src = url; } };
  }

  private openLarge(): void {
    if (this.large !== null) return;
    this.stopPlay();
    const content = el('div', 'plan-fig-large');
    const stage = el('div', 'plan-fig__stage plan-fig-large__stage');
    const words = el('p', 'plan-fig-large__words');
    words.id = `${this.id}-large-desc`;
    const reactions = el('div', 'plan-fig-large__react');
    const bar = el('div', 'plan-fig__bar');
    const several = this.options.refs.length > 1;
    const count = el('span', 'lbl plan-fig__count');
    let barBack: HTMLButtonElement | null = null;
    let barNext: HTMLButtonElement | null = null;
    if (several) {
      barBack = this.button('plan-fig__btn', '‹ Back', () => this.go(this.index - 1, true));
      barNext = this.button('plan-fig__btn', 'Next ›', () => this.go(this.index + 1, true));
      bar.append(barBack, count, barNext);
    }
    // The flip controls, then the reactions, above the picture: both stay
    // in view when the picture is taller than the screen.
    content.append(bar, reactions, stage, words);
    const first = this.shelf.pictureOf(this.options.planId, this.options.refs[this.index] ?? '');
    const openedAt = this.index;
    this.largeStage = stage;
    this.reactionArea = reactions;
    this.reactionUi = null;
    this.reactionKey = '';
    this.resizeObserver?.observe(stage);
    const onResize = (): void => {
      const run = (): void => this.refreshPinPositions();
      const view = this.shelf.document.defaultView;
      if (view?.requestAnimationFrame !== undefined) view.requestAnimationFrame(run);
      else run();
    };
    const placeSpot = (spot: { readonly x: number; readonly y: number }): void => {
      this.pendingSpot = spot;
      this.pinCursor = spot;
      this.pinPreview = spot;
      const picture = this.currentPicture();
      if (picture !== undefined) this.decorateStage(stage, picture, true, stage.querySelector('img, video') ?? undefined);
      this.syncReactionUi();
      this.reactionUi?.input.focus({ preventScroll: true });
    };
    const onStageClick = (event: MouseEvent): void => {
      if (!this.pinMode) return;
      if (event.target instanceof Element && event.target.closest('.plan-fig__pin') !== null) return;
      const media = stage.querySelector('img, video');
      const spot = this.spotAt(stage, media, event.clientX, event.clientY);
      if (spot !== null) placeSpot(spot);
    };
    const onStageKey = (event: KeyboardEvent): void => {
      if (!this.pinMode) return;
      const step = event.shiftKey ? 0.01 : 0.05;
      const base = this.pendingSpot ?? this.pinCursor ?? { x: 0.5, y: 0.5 };
      const move = (dx: number, dy: number): void => {
        const next = { x: Number(Math.min(1, Math.max(0, base.x + dx)).toFixed(4)), y: Number(Math.min(1, Math.max(0, base.y + dy)).toFixed(4)) };
        this.pinCursor = next;
        if (this.pendingSpot !== null) this.pendingSpot = next;
        this.pinPreview = next;
        const picture = this.currentPicture();
        if (picture !== undefined) this.decorateStage(stage, picture, true, stage.querySelector('img, video') ?? undefined);
        this.syncReactionUi();
      };
      if (event.key === 'ArrowLeft') move(-step, 0);
      else if (event.key === 'ArrowRight') move(step, 0);
      else if (event.key === 'ArrowUp') move(0, -step);
      else if (event.key === 'ArrowDown') move(0, step);
      else if (event.key === 'Enter' || event.key === ' ' || event.key === 'Spacebar') {
        event.preventDefault();
        if (this.pendingSpot === null) {
          const spot = this.pinCursor ?? { x: 0.5, y: 0.5 };
          placeSpot(spot);
        } else {
          this.syncReactionUi();
          this.reactionUi?.input.focus({ preventScroll: true });
        }
        return;
      } else return;
      event.preventDefault();
    };
    stage.addEventListener('click', onStageClick);
    stage.addEventListener('keydown', onStageKey);
    this.shelf.document.defaultView?.addEventListener('resize', onResize);
    const paint = (): void => {
      const active = this.shelf.document.activeElement;
      this.paint(stage, words, true);
      this.syncReactionUi();
      count.textContent = `${this.index + 1} of ${this.options.refs.length}`;
      if (several && barBack !== null && barNext !== null) {
        barBack.disabled = this.index === 0;
        barNext.disabled = this.index === this.options.refs.length - 1;
        if (active === barBack && barBack.disabled && !barNext.disabled) barNext.focus();
        else if (active === barNext && barNext.disabled && !barBack.disabled) barBack.focus();
      }
    };
    // Paint before opening, so the dialog focuses an enabled control (or
    // its close button for one picture), never one paint is about to disable.
    paint();
    const initialFocus = barBack === null ? undefined : barBack.disabled ? barNext ?? undefined : barBack;
    const modal = openModal({
      title: this.options.label ?? first?.title ?? 'Picture',
      content,
      cardClass: 'plan-fig-large__card',
      ...(initialFocus === undefined ? {} : { initialFocus }),
      onClose: () => {
        this.large = null;
        this.largeStage = null;
        this.reactionArea = null;
        this.reactionUi = null;
        this.resizeObserver?.unobserve(stage);
        this.pinMode = false;
        this.pendingSpot = null;
        this.pinCursor = null;
        this.pinPreview = null;
        this.reactionKey = '';
        this.reactionStatus = '';
        this.reactionError = '';
        this.reactionText = '';
        stage.removeEventListener('click', onStageClick);
        stage.removeEventListener('keydown', onStageKey);
        this.shelf.document.defaultView?.removeEventListener('resize', onResize);
        this.release(stage);
        // A tile's large view flips its own copy: the tile stays on the
        // picture it showed before Larger was pressed.
        if (this.tile) this.index = openedAt;
        this.refresh();
      },
      onKeydown: (event) => {
        if (this.pinMode || !several || event.target instanceof HTMLVideoElement) return;
        if (event.key === 'ArrowLeft') this.go(this.index - 1, true);
        else if (event.key === 'ArrowRight') this.go(this.index + 1, true);
        else return;
        event.preventDefault();
      },
    });
    this.large = { modal, paint };
  }
}
