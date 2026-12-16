import { describe, expect, it } from 'vitest';
import { placeHealth, type HealthRowMeasure } from './health-row.js';

/** BUILD's bar as the mock draws it at 1440px (#693), in whole pixels: the
 * brand, the tabs and the four buttons (629px), RADAR 140px and ROUND
 * 147px; the pill with its two problems (one line 993px, two lines 588px
 * and 589px as drawn). Every two pieces on a row are 12px apart, and a
 * piece fits where a pixel is left over. */
const MOCK_1440: HealthRowMeasure = {
  inner: 1408,
  gap: 12,
  fixed: [169, 260, 50, 50, 50, 50],
  radar: 140,
  round: 147,
  tickerGap: 8,
  lost: false,
  pill: true,
  chrome: 24,
  pillGap: 8,
  line: [10, 97, 41, 108, 85, 183],
  checks: 397,
  tabsOnRowOne: true,
};

const place = (overrides: Partial<HealthRowMeasure>): string => {
  const { row, lines, ticker } = placeHealth({ ...MOCK_1440, ...overrides });
  return `${row}/${lines}/${ticker}`;
};

describe('the health pill row and RADAR and ROUND beside it (#693)', () => {
  it('at 1440px puts the pill on row 1 on two lines, as wide as its longer line, and RADAR and ROUND step aside', () => {
    expect(placeHealth(MOCK_1440)).toEqual({ row: 'shared', lines: 2, ticker: 'none', twoLines: 589 });
  });

  it('gives what the pill leaves to RADAR, then to ROUND too, each only once it fits whole', () => {
    // Two lines (589px drawn), the six other pieces (629px), RADAR, the
    // gaps and a pixel spare.
    expect(place({ inner: 1442 })).toBe('shared/2/none');
    expect(place({ inner: 1443 })).toBe('shared/2/radar');
    expect(place({ inner: 1597 })).toBe('shared/2/radar');
    expect(place({ inner: 1598 })).toBe('shared/2/both');
  });

  it('prefers the pill on one line to RADAR and ROUND: they take what its one line leaves', () => {
    expect(place({ inner: 1694 })).toBe('shared/2/both');
    expect(place({ inner: 1695 })).toBe('shared/1/none');
    expect(place({ inner: 1847 })).toBe('shared/1/radar');
    expect(place({ inner: 2002 })).toBe('shared/1/both');
  });

  it('takes a row of its own only where even two lines do not fit, and RADAR and ROUND then share row 1 as far as it has room', () => {
    expect(place({ inner: 1291 })).toBe('shared/2/none');
    expect(place({ inner: 1290 })).toBe('own/1/both');
    expect(place({ inner: 992, gap: 8 })).toBe('own/2/both');
    expect(place({ inner: 960, gap: 8 })).toBe('own/2/radar');
    expect(place({ inner: 800, gap: 8 })).toBe('own/2/none');
  });

  it('always shows a lost RADAR and never ROUND: the pill gives way to it', () => {
    const lost = { lost: true, round: 0 };
    expect(place({ ...lost })).toBe('own/1/radar');
    expect(place({ ...lost, inner: 1443 })).toBe('shared/2/radar');
    expect(place({ ...lost, inner: 2001 })).toBe('shared/1/radar');
    // Even where row 1 has no room for it: it then takes its own row.
    expect(place({ ...lost, inner: 600, gap: 8, tabsOnRowOne: false })).toBe('own/2/radar');
  });

  it('puts a healthy pill (no checks shown) on row 1 wherever its short line fits, never on two lines', () => {
    // 459px of pieces, four 8px gaps and 24px of chrome: 515px.
    const healthy = { line: [10, 140, 41, 85, 183], checks: 0 };
    expect(place({ ...healthy })).toBe('shared/1/radar');
    expect(place({ ...healthy, inner: 1217 })).toBe('shared/1/none');
    expect(place({ ...healthy, inner: 1216 })).toBe('own/1/both');
    expect(place({ ...healthy, inner: 1524 })).toBe('shared/1/both');
  });

  it('before the first snapshot (no pill) lets RADAR and ROUND share row 1 as far as it has room', () => {
    expect(place({ pill: false, line: [], checks: 0 })).toBe('own/1/both');
    expect(place({ pill: false, line: [], checks: 0, inner: 960, gap: 8 })).toBe('own/1/radar');
  });

  it('keeps its own row while the tabs have theirs (below 720px)', () => {
    expect(place({ tabsOnRowOne: false, inner: 1408 })).toBe('own/1/both');
    expect(place({ tabsOnRowOne: false, inner: 688, gap: 8 })).toBe('own/2/none');
  });
});
