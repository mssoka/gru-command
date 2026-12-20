/**
 * How many rows a list in the crew rail shows before "Show all N"
 * (owner, 2026-12-20: "why do we have numerous scroll bars? … what am I
 * scrolling?"). The rail's lists are capped by count, never by a height
 * that scrolls inside the page: the page is the one thing that scrolls.
 *
 * A list folds only when that hides at least two rows: hiding one row to
 * show a control as tall as the row saves nothing.
 */

/** Crew rows shown before "Show all" (rows are 48–64px with their gaps).
 * Four (owner, 2026-12-20: "we don't need to display that many. maybe 4 or
 * 5"): with the Break Room right under the crew, four rows leave the day's
 * lesson and its GIF whole on a laptop window without a scroll; five cut
 * the GIF's foot there. */
export const CREW_ROWS_FOLDED = 4;
/** Managed repository rows shown before "Show all": about the 460px the
 * list had as a scroll window (rows are 130–180px). */
export const REPO_ROWS_FOLDED = 3;
/** Transcript rows shown before "Show all" (one line each). */
export const TRANSCRIPT_ROWS_FOLDED = 10;

export interface CountWindow {
  /** Rows to draw. */
  readonly shown: number;
  /** The control under the list: none, "Show all N" or "Show fewer". */
  readonly control: 'none' | 'show-all' | 'show-fewer';
}

/** The rows a list of `total` shows, folded to `folded` unless the reader
 * opened it. */
export function countWindow(total: number, folded: number, expanded: boolean): CountWindow {
  if (!Number.isInteger(total) || total < 0) throw new RangeError(`countWindow: total must be a whole number of rows, got ${total}`);
  if (!Number.isInteger(folded) || folded < 1) throw new RangeError(`countWindow: folded must be at least one row, got ${folded}`);
  if (total - folded < 2) return { shown: total, control: 'none' };
  return expanded ? { shown: total, control: 'show-fewer' } : { shown: folded, control: 'show-all' };
}
