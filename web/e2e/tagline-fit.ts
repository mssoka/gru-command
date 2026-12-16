import type { Page } from '@playwright/test';

export interface TaglineFit {
  /** The bar's height as drawn. */
  readonly height: number;
  /** The bar's height with the tagline forced off. */
  readonly off: number;
  /** Every other piece's box (top, width, height), as drawn and with the
   * tagline off: showing it moves, grows or squeezes nothing else. */
  readonly pieces: string;
  readonly piecesOff: string;
  /** The tagline is drawn. */
  readonly shown: boolean;
  /** Drawn on the switch's line, left of the switch. */
  readonly beside: boolean;
}

/**
 * Resize the page, then measure the tagline at once (#693). A resize event
 * and a ResizeObserver run before the next frame is drawn, so the bar is
 * never drawn in a stale state; but a script that reads the layout before
 * that frame would see one. The resize event the page would get, sent now,
 * measures it first.
 */
export async function resizeTo(page: Page, width: number, height: number): Promise<void> {
  await page.setViewportSize({ width, height });
  await page.evaluate(() => window.dispatchEvent(new Event('resize')));
}

/**
 * The top bar's height, and its height with the "ONE GRU · ONE WINDOW"
 * tagline forced off (#693), read in one pass. Off is set here by hand, so
 * it holds whatever the stylesheet says: on PLAN the tagline takes no room;
 * on BUILD it is laid out as main lays it out (from 561px main keeps the
 * tagline's width under the title, on a line of no height beside the
 * switch's; below that it has none). The tagline shows only where it
 * costs nothing, so the two heights, and every other piece's box (the room
 * between them aside), are always equal.
 */
export async function taglineFit(page: Page): Promise<TaglineFit> {
  return page.evaluate(() => {
    const bar = document.getElementById('command-bar')!;
    const sub = bar.querySelector<HTMLElement>('.command-bar__sub')!;
    const tagline = sub.querySelector<HTMLElement>('.command-bar__tagline')!;
    const rooms = sub.querySelector('.room-switch')!.getBoundingClientRect();
    const box = tagline.getBoundingClientRect();
    const shown = getComputedStyle(tagline).visibility === 'visible' && box.height > 0;
    const beside = shown && box.right <= rooms.left && Math.abs((box.top + box.bottom) / 2 - (rooms.top + rooms.bottom) / 2) <= 2;
    const boxes = (): string => [...bar.children]
      .filter((piece) => !piece.contains(sub) && (piece.childElementCount > 0 || (piece.textContent ?? '').trim() !== ''))
      .map((piece) => {
        const { top, width, height } = piece.getBoundingClientRect();
        return `${piece.id || piece.className}: ${top} ${width} ${height}`;
      })
      .join(', ');
    const height = bar.getBoundingClientRect().height;
    const pieces = boxes();
    const kept = [sub.getAttribute('style'), tagline.getAttribute('style')] as const;
    if (bar.classList.contains('plan-bar') || window.innerWidth < 561) {
      tagline.style.cssText = 'display: none';
    } else {
      sub.style.cssText = 'display: grid; gap: 0';
      tagline.style.cssText = 'display: block; grid-row: 2; height: 0; overflow: hidden; visibility: hidden';
    }
    const off = bar.getBoundingClientRect().height;
    const piecesOff = boxes();
    const restore = (node: HTMLElement, style: string | null): void => {
      if (style === null) node.removeAttribute('style');
      else node.setAttribute('style', style);
    };
    restore(sub, kept[0]);
    restore(tagline, kept[1]);
    return { height, off, pieces, piecesOff, shown, beside };
  });
}
