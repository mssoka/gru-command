/**
 * The crew rail at cockpit width (>= 1100px) is no scroll window of its
 * own (owner, 2026-12-20: "why do we have numerous scroll bars? … what am
 * I scrolling?"). The page is the one thing that scrolls, and the rail
 * rides it:
 *
 * - A rail that fits the window stays pinned under the command bar (the
 *   stylesheet's sticky `top`; nothing here).
 * - A taller rail moves with the page. Scrolling down, it stops when its
 *   foot reaches the window's foot and stays there; scrolling up, it stops
 *   when its top reaches the top and stays there. So every part of it,
 *   the CREW tabs and the Break Room's GIF alike, is one short scroll away
 *   wherever the page is.
 *
 * Both are `position: sticky`; this controller only picks which edge holds
 * and where the rail sits in its column when the direction turns:
 *
 * - `down`: the rail's top margin puts it where it is now, and a sticky
 *   `top` of (window − foot gap − rail height) holds its foot.
 * - `up`: the rail sits at its column's end with a bottom margin that puts
 *   it where it is now, and a sticky `bottom` holds its top at the top gap
 *   (a top margin would stop it: sticky never moves a box's margin out of
 *   its column).
 *
 * The browser moves the rail on every frame; this code runs only when the
 * direction turns or a size changes. The turn is seen in the scroll event
 * after the page moved, so a rail held at one edge starts to move one
 * scroll step after the page turns (a wheel notch), never with a jump.
 */

import type { MediaQueryLike } from './console.js';

/** Fired on the rail by code that changed its height and is about to
 * scroll something in it into view: the rail settles first, at once. */
export const RAIL_SETTLE_EVENT = 'gru:rail-settle';

/** Settle the rail around `node` now (it just grew or shrank), before a
 * `scrollIntoView` reads where things are. A rail with no controller (a
 * test DOM, the stacked rail) ignores it. */
export function settleRail(node: HTMLElement): void {
  node.dispatchEvent(new Event(RAIL_SETTLE_EVENT, { bubbles: true }));
}

export type ScrollDirection = 'down' | 'up';

export interface RailStickGeometry {
  /** The window's height, less any horizontal scrollbar. */
  readonly viewport: number;
  /** Where the rail's top rests when it holds at the top. */
  readonly topGap: number;
  /** The gap the rail's foot keeps from the window's foot. */
  readonly footGap: number;
  readonly railHeight: number;
  /** The page offset of the top of the rail's column. */
  readonly areaTop: number;
  /** The column's height without the rail: the tallest other pane. */
  readonly areaHeight: number;
  /** The page offset the rail's top should keep. */
  readonly railTop: number;
  readonly direction: ScrollDirection;
}

export type RailStickPlan =
  | { readonly mode: 'off' }
  | { readonly mode: 'down'; readonly marginTop: number; readonly top: number }
  | { readonly mode: 'up'; readonly marginBottom: number; readonly bottom: number };

/** Where the rail sits and which edge holds, for one geometry. `off` when
 * it fits the window (the stylesheet pins it) or is the tallest pane (it
 * sets the column's height and has nowhere to move). */
export function railStickPlan(geometry: RailStickGeometry): RailStickPlan {
  const { viewport, topGap, footGap, railHeight, areaTop, areaHeight, railTop, direction } = geometry;
  const room = areaHeight - railHeight;
  if (room <= 0 || railHeight <= viewport - topGap - footGap) return { mode: 'off' };
  const offset = Math.min(Math.max(railTop - areaTop, 0), room);
  return direction === 'down'
    ? { mode: 'down', marginTop: offset, top: viewport - footGap - railHeight }
    : { mode: 'up', marginBottom: room - offset, bottom: viewport - topGap - railHeight };
}

export interface RailStickOptions {
  readonly rail: HTMLElement;
  /** The grid the rail is a pane of. */
  readonly area: HTMLElement;
  /** The other panes of its row (the board, the chat pane): the tallest
   * sets the column's height. */
  readonly panes: readonly HTMLElement[];
  readonly view: Window;
  /** True at cockpit width, where the rail is sticky. */
  readonly active: MediaQueryLike;
  readonly topGap: () => number;
  readonly footGap: () => number;
}

export class RailStick {
  private readonly options: RailStickOptions;
  private direction: ScrollDirection = 'down';
  private lastScrollY: number;
  /** The page offset of the rail's top when last seen. */
  private railTop: number | null = null;
  private mode: RailStickPlan['mode'] = 'off';
  private applied = '';

  constructor(options: RailStickOptions) {
    this.options = options;
    const { rail, view, active, panes } = options;
    this.lastScrollY = view.scrollY;
    view.addEventListener('scroll', () => this.onScroll(), { passive: true });
    view.addEventListener('resize', () => this.sync());
    active.addEventListener?.('change', () => this.sync());
    rail.addEventListener(RAIL_SETTLE_EVENT, () => this.sync());
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(() => this.sync());
      observer.observe(rail);
      for (const pane of panes) observer.observe(pane);
    }
    this.sync();
  }

  /** Place the rail for the current sizes, keeping its top where it was. */
  sync(): void {
    this.apply(this.railTop ?? this.currentRailTop());
  }

  private onScroll(): void {
    const scrollY = this.options.view.scrollY;
    const direction: ScrollDirection = scrollY > this.lastScrollY ? 'down' : scrollY < this.lastScrollY ? 'up' : this.direction;
    this.lastScrollY = scrollY;
    if (!this.turn(direction) && this.mode !== 'off') this.railTop = this.currentRailTop();
  }

  private areaTop(): number {
    return this.options.area.getBoundingClientRect().top + this.options.view.scrollY;
  }

  /** The page turned: hold the rail where it is now, and let the other
   * edge stop it. False when it was already going that way. */
  private turn(direction: ScrollDirection): boolean {
    if (direction === this.direction) return false;
    this.direction = direction;
    this.apply(this.currentRailTop());
    return true;
  }

  private currentRailTop(): number {
    return this.options.rail.getBoundingClientRect().top + this.options.view.scrollY;
  }

  private apply(railTop: number): void {
    const { rail, panes, view, active } = this.options;
    const plan: RailStickPlan = active.matches
      ? railStickPlan({
          viewport: view.document.documentElement.clientHeight,
          topGap: this.options.topGap(),
          footGap: this.options.footGap(),
          railHeight: rail.offsetHeight,
          areaTop: this.areaTop(),
          areaHeight: Math.max(0, ...panes.filter((pane) => !pane.hidden).map((pane) => pane.offsetHeight)),
          railTop,
          direction: this.direction,
        })
      : { mode: 'off' };
    this.mode = plan.mode;
    const key = JSON.stringify(plan);
    if (key !== this.applied) {
      this.applied = key;
      if (plan.mode === 'off') {
        delete rail.dataset.stick;
        rail.style.removeProperty('--rail-stick-offset');
        rail.style.removeProperty('--rail-stick-inset');
      } else {
        rail.dataset.stick = plan.mode;
        rail.style.setProperty('--rail-stick-offset', `${plan.mode === 'down' ? plan.marginTop : plan.marginBottom}px`);
        rail.style.setProperty('--rail-stick-inset', `${plan.mode === 'down' ? plan.top : plan.bottom}px`);
      }
    }
    this.railTop = plan.mode === 'off' ? null : this.currentRailTop();
  }
}
