import { describe, expect, it } from 'vitest';
import { CREW_ROWS_FOLDED, REPO_ROWS_FOLDED, TRANSCRIPT_ROWS_FOLDED, countWindow } from './count-window.js';

/**
 * The crew rail's lists show their first rows by count, with "Show all N"
 * for the rest (owner, 2026-12-20: "why do we have numerous scroll bars?
 * … what am I scrolling?"): no list scrolls inside the page.
 */
describe('countWindow: the rows a rail list shows before "Show all"', () => {
  it('a list that fits shows every row and no control', () => {
    expect(countWindow(0, 7, false)).toEqual({ shown: 0, control: 'none' });
    expect(countWindow(7, 7, false)).toEqual({ shown: 7, control: 'none' });
    // Opening a list that fits changes nothing either.
    expect(countWindow(7, 7, true)).toEqual({ shown: 7, control: 'none' });
  });

  it('never folds away a single row: the control would be as tall as the row it hides', () => {
    expect(countWindow(8, 7, false)).toEqual({ shown: 8, control: 'none' });
  });

  it('a longer list shows its first rows and "Show all"; opened, every row and "Show fewer"', () => {
    expect(countWindow(9, 7, false)).toEqual({ shown: 7, control: 'show-all' });
    expect(countWindow(24, 7, false)).toEqual({ shown: 7, control: 'show-all' });
    expect(countWindow(24, 7, true)).toEqual({ shown: 24, control: 'show-fewer' });
  });

  it('the rail\'s lists fold short: four crew rows, so the Break Room under them needs no scroll', () => {
    // Crew rows are 48–64px: four leave the day's lesson and GIF on screen.
    expect(CREW_ROWS_FOLDED).toBe(4);
    // Repository rows are 130–180px: three are about the old 460px window.
    expect(REPO_ROWS_FOLDED).toBe(3);
    expect(TRANSCRIPT_ROWS_FOLDED).toBe(10);
  });

  it('refuses a count that is not a whole number of rows', () => {
    expect(() => countWindow(-1, 7, false)).toThrow(RangeError);
    expect(() => countWindow(2.5, 7, false)).toThrow(/whole number of rows/u);
    expect(() => countWindow(10, 0, false)).toThrow(/at least one row/u);
  });
});
