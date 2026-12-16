import type { Page } from '@playwright/test';

/** A piece of the top bar: the four icon buttons count as one, `buttons`. */
export type BarPiece = 'brand' | 'tabs' | 'radar' | 'round' | 'health' | 'picker' | 'buttons';

export interface BarFootprint {
  /** The top bar's height as drawn. */
  readonly height: number;
  /** The pieces drawn, row by row from the top, each row left to right. */
  readonly rows: readonly (readonly BarPiece[])[];
  /** A tagline is anywhere on the page. */
  readonly tagline: boolean;
}

/**
 * The top bar as drawn, read in one pass (#693): its height and which of
 * its pieces share which row. The PLAN and BUILD tabs are a piece of their
 * own right after the brand; main's "ONE GRU · ONE WINDOW" tagline is gone
 * (the old PLAN | BUILD switch took its place under the title, then the
 * tabs took the switch's). A piece not drawn (hidden, or no width) is left
 * out. A piece joins a row when its middle lies inside the boxes already on
 * it, so the tabs (held to the top of row 1) and a taller health pill still
 * read as one row.
 */
export async function barFootprint(page: Page): Promise<BarFootprint> {
  return page.evaluate(() => {
    const bar = document.getElementById('command-bar')!;
    const pieces: ReadonlyArray<readonly [string, string]> = [
      ['brand', '.command-bar__brand'],
      ['tabs', ':scope > .room-tabs'],
      ['radar', '#command-radar'],
      ['round', '#command-round'],
      ['health', '#command-health'],
      ['picker', '#plan-picker-mount'],
      ['buttons', '#sound-toggle'],
      ['buttons', '#notification-bell'],
      ['buttons', '#theme-toggle'],
      ['buttons', '#settings-toggle'],
    ];
    const drawn = pieces.flatMap(([name, selector]) => {
      const piece = bar.querySelector(selector);
      if (piece === null) return [];
      const box = piece.getBoundingClientRect();
      return box.width > 0 && box.height > 0 ? [{ name, box }] : [];
    }).sort((a, b) => a.box.top - b.box.top);
    const rows: Array<{ top: number; bottom: number; pieces: Array<{ name: string; left: number }> }> = [];
    for (const { name, box } of drawn) {
      const middle = box.top + box.height / 2;
      const row = rows.find((candidate) => middle >= candidate.top && middle <= candidate.bottom);
      if (row === undefined) {
        rows.push({ top: box.top, bottom: box.bottom, pieces: [{ name, left: box.left }] });
      } else {
        row.top = Math.min(row.top, box.top);
        row.bottom = Math.max(row.bottom, box.bottom);
        row.pieces.push({ name, left: box.left });
      }
    }
    const names = rows.map((row) => row.pieces
      .sort((a, b) => a.left - b.left)
      .map((piece) => piece.name)
      .filter((name, index, all) => index === 0 || name !== all[index - 1]));
    return {
      height: bar.getBoundingClientRect().height,
      rows: names,
      tagline: document.querySelector('.command-bar__tagline') !== null || (document.body.textContent ?? '').includes('ONE WINDOW'),
    };
  }) as Promise<BarFootprint>;
}
