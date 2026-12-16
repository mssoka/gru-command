import type { Page } from '@playwright/test';

export interface BarFootprint {
  /** The top bar's height as drawn. */
  readonly height: number;
  /** The bar's height with main's brand in the switch's place. */
  readonly main: number;
  /** The brand's height. */
  readonly brand: number;
  /** A tagline is anywhere on the page. */
  readonly tagline: boolean;
}

/**
 * The top bar's height, and the height it has with main's brand (#693),
 * read in one pass. Main (324d4b20) had the "ONE GRU · ONE WINDOW" tagline
 * under the title from 561px, and only the title below that; the PLAN |
 * BUILD switch takes its place on both bars and there is no tagline. Main's
 * tagline is put back here by hand, with main's style, in the switch's
 * place, then the switch is put back. Checked against main's own build at
 * every 4px from 360 to 1920, this gives main's height at each width.
 * The brand is narrower than main's from 561px, so the bar can come out a
 * row shorter than main's; the switch must never make it taller.
 */
export async function barFootprint(page: Page): Promise<BarFootprint> {
  return page.evaluate(() => {
    const bar = document.getElementById('command-bar')!;
    const rooms = bar.querySelector<HTMLElement>('.command-bar__names .room-switch')!;
    const height = bar.getBoundingClientRect().height;
    const brand = bar.querySelector('.command-bar__brand')!.getBoundingClientRect().height;
    const tagline = document.querySelector('.command-bar__tagline') !== null || (document.body.textContent ?? '').includes('ONE WINDOW');
    // Main's tagline, as main's stylesheet drew it; hidden at 560px and below.
    const mains = document.createElement('span');
    mains.textContent = 'ONE GRU · ONE WINDOW';
    mains.style.cssText = window.matchMedia('(max-width: 560px)').matches
      ? 'display: none'
      : 'font-size: 9px; font-weight: 800; letter-spacing: 0.2em; text-transform: uppercase; white-space: nowrap';
    rooms.replaceWith(mains);
    const main = bar.getBoundingClientRect().height;
    mains.replaceWith(rooms);
    return { height, main, brand, tagline };
  });
}
