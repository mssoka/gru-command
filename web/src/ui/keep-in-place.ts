/**
 * What the owner's hand or eyes are on stays where it is while a part of
 * the page is drawn anew (#693). Something that comes in above it by itself
 * (a Challenge finding over the Blueprint, a box on the waves page) must
 * not move what the pointer rests on or the finger is over, or a press
 * meant for one thing lands on another.
 *
 * Each part that draws itself anew marks what can be held in place with
 * `data-anchor` (a key that names the same thing in what is drawn anew),
 * watches where the pointer or finger is (`PointerPlace`), takes the anchor
 * before it draws (`anchorIn`) and puts it back after (`keepAnchor`), by
 * scrolling. Challenge (plan-challenge.ts) and the waves page
 * (plan-waves.ts) both do.
 */

export interface Point {
  readonly x: number;
  readonly y: number;
}

/** Where the pointer or finger last was over a part, in the window; null
 * once a mouse left it (a finger leaves after every tap, so a finger's
 * place stays). */
export class PointerPlace {
  private at: Point | null = null;

  constructor(root: HTMLElement) {
    const at = (event: PointerEvent): void => {
      this.at = { x: event.clientX, y: event.clientY };
    };
    root.addEventListener('pointerdown', at);
    root.addEventListener('pointermove', at);
    root.addEventListener('pointerleave', (event) => {
      if (event.pointerType === 'mouse') this.at = null;
    });
  }

  get point(): Point | null {
    return this.at;
  }
}

/** What the owner's hand or eyes are on, and where its top stood. */
export interface Anchor {
  readonly node: Element;
  /** Its `data-anchor`: what names it in what is drawn anew. */
  readonly key: string;
  readonly top: number;
}

/** The anchor under `point` in `root` (its nearest `[data-anchor]`), else
 * the one holding the focus there; null when neither is in `root`. */
export function anchorIn(root: HTMLElement, point: Point | null, active: Element | null = document.activeElement): Anchor | null {
  const hit = point === null || typeof document.elementFromPoint !== 'function' ? null : document.elementFromPoint(point.x, point.y);
  const under = hit !== null && root.contains(hit) ? hit.closest('[data-anchor]') : null;
  const focused = active !== null && root.contains(active) ? active.closest('[data-anchor]') : null;
  const node = under ?? focused;
  if (node === null || !root.contains(node)) return null;
  return { node, key: node.getAttribute('data-anchor') ?? '', top: node.getBoundingClientRect().top };
}

/** The nearest ancestor that scrolls, else the page. */
export function scrollerOf(node: HTMLElement): HTMLElement {
  for (let at = node.parentElement; at !== null; at = at.parentElement) {
    const overflow = getComputedStyle(at).overflowY;
    if ((overflow === 'auto' || overflow === 'scroll') && at.scrollHeight > at.clientHeight) return at;
  }
  return (document.scrollingElement as HTMLElement | null) ?? document.documentElement;
}

/**
 * Scrolls `node` by `delta` (down when above zero): the boxes that scroll
 * it first, nearest first (the Blueprint pane, owner ruling 2026-12-19),
 * then the page for what they could not.
 */
export function scrollNodeBy(node: HTMLElement, delta: number): void {
  const page = (document.scrollingElement as HTMLElement | null) ?? document.documentElement;
  let rest = delta;
  for (let box = scrollerOf(node); Math.abs(rest) > 0.5; box = scrollerOf(box)) {
    if (box === page) {
      if (typeof window.scrollBy === 'function') window.scrollBy(0, rest);
      return;
    }
    const before = box.scrollTop;
    box.scrollTop = before + rest;
    rest -= box.scrollTop - before;
  }
}

/**
 * Puts the anchor back where it stood, by scrolling: the same node while it
 * is still in `root`, else the one drawn anew with its key. Returns how far
 * it moved that the page could not follow: below zero when it moved up by
 * more than the page could scroll up (something above it went near the top
 * of the page); a part can hold that height open (the waves page's gap).
 */
export function keepAnchor(root: HTMLElement, anchor: Anchor | null, scroller?: HTMLElement): number {
  if (anchor === null) return 0;
  const node = anchor.node.isConnected && root.contains(anchor.node)
    ? anchor.node
    : root.querySelector(`[data-anchor="${CSS.escape(anchor.key)}"]`);
  if (node === null) return 0;
  const moved = node.getBoundingClientRect().top - anchor.top;
  if (Math.abs(moved) < 0.5) return 0;
  // The box that scrolls the anchor: a chapter that scrolls inside the
  // Blueprint pane (owner ruling 2026-12-19), else the page.
  const page = scroller ?? scrollerOf(node as HTMLElement);
  const before = page.scrollTop;
  page.scrollTop = before + moved;
  return moved - (page.scrollTop - before);
}
