// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SHRINK_AFTER_MS,
  choosePlace,
  detailsChoices,
  measureHealthRow,
  pillSignature,
  placeHealth,
  reserveDigits,
  watchHealthRow,
  type HealthRowMeasure,
  type HealthRowShape,
} from './health-row.js';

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

const shape = (row: HealthRowShape['row'], lines: HealthRowShape['lines'], ticker: HealthRowShape['ticker']): HealthRowShape => ({ row, lines, ticker });
const named = ({ row, lines, ticker }: HealthRowShape): string => `${row}/${lines}/${ticker}`;

/** At 1440px the pill's two lines leave 118px (shared/2/none); its checks
 * at 700px do not fit beside the rest even on two lines (own/1/both); at
 * 662px two lines fit again with only 20px to spare. */
const ROOMY = MOCK_1440;
const TOO_WIDE: HealthRowMeasure = { ...MOCK_1440, checks: 700 };
const TIGHT: HealthRowMeasure = { ...MOCK_1440, checks: 662 };

describe('the bar keeps its height while a count changes (#714)', () => {
  it('counts every number at its reserved width: two digits, more where it has more', () => {
    expect(reserveDigits('9 need a look')).toBe(reserveDigits('10 need a look'));
    expect(reserveDigits('deploy 9 behind · 1 QUEUED')).toBe('deploy 00 behind · 00 QUEUED');
    expect(reserveDigits('deploy 100 behind')).toBe('deploy 000 behind');
    expect(reserveDigits('RESTART PENDING')).toBe('RESTART PENDING');
  });

  it('keeps its shape while the pill changes and still fits, where a resize would take a smaller one', () => {
    // One line now fits too, with 10px to spare: not enough to go back.
    const shorter = { ...MOCK_1440, checks: 101 };
    expect(choosePlace(shorter, shape('shared', 2, 'none'), 'content')).toEqual({ place: { ...shape('shared', 2, 'none'), twoLines: 589 }, shrinkTo: null });
    expect(named(choosePlace(shorter, shape('shared', 2, 'none'), 'resize').place)).toBe('shared/1/none');
  });

  it('grows at once where its shape no longer fits, by as little as it can', () => {
    expect(named(choosePlace(TOO_WIDE, shape('shared', 2, 'none'), 'content').place)).toBe('own/1/both');
    // ROUND steps aside before the pill leaves row 1.
    const wide = { ...MOCK_1440, inner: 1598 };
    expect(named(choosePlace(wide, shape('shared', 2, 'both'), 'content').place)).toBe('shared/2/both');
    expect(named(choosePlace({ ...wide, checks: 566 }, shape('shared', 2, 'both'), 'content').place)).toBe('shared/2/radar');
  });

  it('grows in lines first, beside the same RADAR and ROUND, so the pill\'s left edge stays where it is', () => {
    // One line beside RADAR and ROUND fits at 2002px; 20px more checks and
    // it does not. ROUND stepping aside would slide the pill left; two
    // lines keep it where it is.
    const grown = { ...MOCK_1440, inner: 2002, checks: 417 };
    expect(named(choosePlace(grown, shape('shared', 1, 'both'), 'content').place)).toBe('shared/2/both');
    // A resize takes the best shape: one line, ROUND aside.
    expect(named(choosePlace(grown, shape('shared', 1, 'both'), 'resize').place)).toBe('shared/1/radar');
  });

  it('offers a smaller shape only where it fits with 48px to spare, and takes it when the wait runs out', () => {
    // Two lines leave 48px at an inner width of 1338px, 47px at 1337px.
    expect(choosePlace({ ...ROOMY, inner: 1337 }, shape('own', 1, 'both'), 'content').shrinkTo).toBeNull();
    const roomy = choosePlace({ ...ROOMY, inner: 1338 }, shape('own', 1, 'both'), 'content');
    expect(named(roomy.place)).toBe('own/1/both');
    expect(roomy.shrinkTo === null ? null : named(roomy.shrinkTo)).toBe('shared/2/none');
    expect(named(choosePlace({ ...ROOMY, inner: 1338 }, shape('own', 1, 'both'), 'settle').place)).toBe('shared/2/none');
    // The wait ran out, but the room went: it stays.
    expect(named(choosePlace({ ...ROOMY, inner: 1337 }, shape('own', 1, 'both'), 'settle').place)).toBe('own/1/both');
  });

  it('shows a lost RADAR at once, whatever shape the bar had', () => {
    const lost = { ...MOCK_1440, lost: true, round: 0 };
    expect(named(choosePlace(lost, shape('shared', 2, 'none'), 'content').place)).toBe('own/1/radar');
    expect(named(choosePlace(lost, shape('shared', 1, 'both'), 'content').place)).toBe('own/1/radar');
  });
});

describe('after a press on "details" (#714)', () => {
  const names = (measure: HealthRowMeasure, previous: HealthRowShape): string[] => detailsChoices(measure, previous).map(named);

  it('keeps the shape while it fits, then grows taller beside the same RADAR and ROUND, then takes a row of its own; never steps RADAR or ROUND aside', () => {
    // The shape still fits: it comes first.
    expect(names(MOCK_1440, shape('shared', 2, 'none'))[0]).toBe('shared/2/none');
    // One line beside both no longer fits; two lines beside both do.
    expect(names({ ...MOCK_1440, inner: 2002, checks: 417 }, shape('shared', 1, 'both')).slice(0, 2)).toEqual(['shared/2/both', 'own/1/both']);
    // Two lines beside both no longer fit at 1598px: where "content" steps
    // ROUND aside (and slides the pill along under the pointer), "details"
    // takes a row of its own.
    const grown = { ...MOCK_1440, inner: 1598, checks: 566 };
    expect(named(choosePlace(grown, shape('shared', 2, 'both'), 'content').place)).toBe('shared/2/radar');
    const choices = names(grown, shape('shared', 2, 'both'));
    expect(choices[0]).toBe('own/1/both');
    expect(choices.every((choice) => choice.startsWith('own/'))).toBe(true);
    // The last choice always fits: its own row, on two lines.
    expect(choices.at(-1)).toBe('own/2/none');
  });
});

describe('pillSignature: what the fit reads (#714)', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('reads 9 and 10 alike, titles and names not at all, and every other attribute and word', () => {
    const { pill, summary, deploy } = buildBar('9');
    const before = pillSignature(pill);
    summary.textContent = '10 need a look';
    deploy.title = 'deploy: 10 commits behind';
    deploy.setAttribute('aria-label', 'deploy 10 behind');
    expect(pillSignature(pill)).toBe(before);
    deploy.textContent = 'deploy 100 behind';
    expect(pillSignature(pill)).not.toBe(before);
    deploy.textContent = 'deploy 10 behind';
    pill.dataset.details = 'open';
    expect(pillSignature(pill)).not.toBe(before);
  });
});

/** A bar whose pieces are drawn 8px a character (or `data-w` px), the
 * hidden ones 0: enough layout for the measure. */
function stubLayout(): void {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element): DOMRect {
    const fixed = this.getAttribute('data-w');
    const width = this.closest('[hidden]') !== null ? 0 : fixed !== null ? Number(fixed) : (this.textContent ?? '').length * 8;
    return { x: 0, y: 0, left: 0, top: 0, right: width, bottom: 14, width, height: 14, toJSON: () => ({}) } as DOMRect;
  });
}

function buildBar(count: string): { bar: HTMLElement; pill: HTMLElement; ticker: HTMLElement; summary: HTMLElement; deploy: HTMLElement } {
  document.body.innerHTML = `
    <header class="command-bar" id="command-bar">
      <div class="command-bar__brand" data-w="169"></div>
      <nav class="room-tabs" data-w="260"></nav>
      <div class="command-bar__ticker"><span id="command-radar" data-w="140"></span><span id="command-round" data-w="147"></span></div>
      <div class="command-health" id="command-health" role="group">
        <span class="command-health__dot" data-w="10"></span>
        <span class="command-health__summary" id="command-health-summary">${count} need a look</span>
        <span class="command-health__parts" id="command-health-parts"><span class="command-health__part" data-check="deploy">deploy ${count} behind</span></span>
        <span class="pp-chip board-wakes" id="board-wakes">⚡ <span class="num">${count}</span> wakes</span>
      </div>
      <button class="pp-btn" data-w="50"></button>
      <button class="pp-btn" data-w="50" hidden></button>
    </header>`;
  const get = (id: string): HTMLElement => {
    const element = document.getElementById(id) ?? document.querySelector<HTMLElement>(id);
    if (element === null) throw new Error(`test bar: no ${id}`);
    return element;
  };
  return { bar: get('command-bar'), pill: get('command-health'), ticker: get('.command-bar__ticker'), summary: get('command-health-summary'), deploy: get('.command-health__part') };
}

describe('measuring the pill (#714)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('reads 9 and 10 the same, and 100 wider, and leaves the bar as it was', () => {
    stubLayout();
    const read = (count: string): HealthRowMeasure => {
      const { bar, pill } = buildBar(count);
      const html = bar.outerHTML;
      const measure = measureHealthRow(bar, pill);
      expect(bar.outerHTML).toBe(html);
      return measure;
    };
    const nine = read('9');
    const ten = read('10');
    expect(ten.line).toEqual(nine.line);
    expect(ten.checks).toBe(nine.checks);
    expect(nine.checks).toBe('deploy 00 behind'.length * 8);
    // The dot, the summary and the wake chip; the hidden button is not a piece.
    expect(nine.line).toHaveLength(3);
    expect(nine.fixed).toEqual([169, 260, 50]);
    expect(read('100').checks).toBe(nine.checks + 8);
  });
});

describe('watchHealthRow: the bar\'s shape as the pill changes (#714)', () => {
  let measure: HealthRowMeasure = ROOMY;
  let resized: (() => void) | null = null;
  let fits = 0;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    measure = ROOMY;
    resized = null;
    fits = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  function watch(): { bar: HTMLElement; pill: HTMLElement; ticker: HTMLElement; change: (next: HealthRowMeasure, text: string) => Promise<void> } {
    const { bar, pill, ticker, summary } = buildBar('9');
    const win = {
      addEventListener: (type: string, listener: () => void) => {
        if (type === 'resize') resized = listener;
      },
      MutationObserver: window.MutationObserver,
      requestAnimationFrame: (callback: () => void) => callback(),
      setTimeout: (callback: () => void, ms: number) => setTimeout(callback, ms),
      clearTimeout: (id: number) => clearTimeout(id),
      document: { fonts: { ready: new Promise<never>(() => undefined) } },
    } as unknown as Window & typeof globalThis;
    watchHealthRow(bar, pill, win, () => {
      fits += 1;
      return measure;
    });
    return {
      bar,
      pill,
      ticker,
      // The pill's text changes, and with it what the measure reads.
      change: async (next, text) => {
        measure = next;
        summary.textContent = text;
        await vi.waitFor(() => expect(summary.textContent).toBe(text));
        await new Promise<void>((resolve) => queueMicrotask(resolve));
      },
    };
  }

  const shapeOf = (bar: HTMLElement): string => `${bar.dataset.healthRow ?? '-'}/${bar.dataset.healthLines ?? '-'}/${bar.dataset.ticker ?? '-'}`;

  it('grows at once, and goes back only once a smaller shape has fitted with room to spare for 10s', async () => {
    const { bar, change } = watch();
    expect(shapeOf(bar)).toBe('shared/2/none');
    await change(TOO_WIDE, 'too wide');
    expect(shapeOf(bar)).toBe('own/1/both');
    await change(ROOMY, 'roomy');
    expect(shapeOf(bar)).toBe('own/1/both');
    vi.advanceTimersByTime(SHRINK_AFTER_MS - 1);
    expect(shapeOf(bar)).toBe('own/1/both');
    vi.advanceTimersByTime(1);
    expect(shapeOf(bar)).toBe('shared/2/none');
  });

  it('waits again from the start when the room to spare goes and comes back', async () => {
    const { bar, change } = watch();
    await change(TOO_WIDE, 'too wide');
    await change(ROOMY, 'roomy');
    vi.advanceTimersByTime(SHRINK_AFTER_MS / 2);
    // Two lines fit again, but with 20px to spare.
    await change(TIGHT, 'tight');
    vi.advanceTimersByTime(SHRINK_AFTER_MS);
    expect(shapeOf(bar)).toBe('own/1/both');
    await change(ROOMY, 'roomy');
    vi.advanceTimersByTime(SHRINK_AFTER_MS - 1);
    expect(shapeOf(bar)).toBe('own/1/both');
    vi.advanceTimersByTime(1);
    expect(shapeOf(bar)).toBe('shared/2/none');
  });

  it('fits nothing again where only digits changed inside their reserved slots, and fits again where anything else did', async () => {
    const { change } = watch();
    expect(fits).toBe(1);
    for (const count of [10, 11, 99, 9]) await change(ROOMY, `${String(count)} need a look`);
    expect(fits).toBe(1);
    await change(ROOMY, '100 need a look');
    expect(fits).toBe(2);
    await change(ROOMY, 'all healthy');
    expect(fits).toBe(3);
  });

  /** The pointer on the bar, as `:hover` reads it, until `leave`. */
  const hover = (bar: HTMLElement): { leave: () => void } => {
    let hovered = true;
    const matches = bar.matches.bind(bar);
    vi.spyOn(bar, 'matches').mockImplementation((selector: string) => (selector === ':hover' ? hovered : matches(selector)));
    return {
      leave: () => {
        hovered = false;
        bar.dispatchEvent(new PointerEvent('pointerleave'));
      },
    };
  };

  it('never goes back to a smaller shape by itself under a resting pointer: it waits for the pointer to leave', async () => {
    const { bar, change } = watch();
    await change(TOO_WIDE, 'too wide');
    await change(ROOMY, 'roomy');
    const pointer = hover(bar);
    vi.advanceTimersByTime(SHRINK_AFTER_MS * 3);
    expect(shapeOf(bar)).toBe('own/1/both');
    pointer.leave();
    expect(shapeOf(bar)).toBe('shared/2/none');
  });

  it('never goes back to a smaller shape by itself while the focus is in the pill: it waits for the focus to leave', async () => {
    const { bar, pill, change } = watch();
    const control = document.createElement('button');
    control.className = 'command-health__more';
    pill.append(control);
    await change(TOO_WIDE, 'too wide');
    await change(ROOMY, 'roomy');
    control.focus();
    expect(document.activeElement).toBe(control);
    vi.advanceTimersByTime(SHRINK_AFTER_MS * 3);
    expect(shapeOf(bar)).toBe('own/1/both');
    control.blur();
    control.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }));
    expect(shapeOf(bar)).toBe('shared/2/none');
  });

  it('reads the fit again when the pointer leaves: a smaller shape that no longer has room is not taken', async () => {
    const { bar, change } = watch();
    await change(TOO_WIDE, 'too wide');
    await change(ROOMY, 'roomy');
    const pointer = hover(bar);
    vi.advanceTimersByTime(SHRINK_AFTER_MS);
    // The room went with no change to the pill (a font, say).
    measure = TIGHT;
    pointer.leave();
    expect(shapeOf(bar)).toBe('own/1/both');
  });

  it('fits at once on a resize, whoever holds the pointer', async () => {
    const { bar, change } = watch();
    await change(TOO_WIDE, 'too wide');
    await change(ROOMY, 'roomy');
    hover(bar);
    vi.advanceTimersByTime(SHRINK_AFTER_MS);
    if (resized === null) throw new Error('no resize listener');
    resized();
    expect(shapeOf(bar)).toBe('shared/2/none');
  });

  it('takes the best shape at once on a resize', async () => {
    const { bar, change } = watch();
    await change(TOO_WIDE, 'too wide');
    await change(ROOMY, 'roomy');
    expect(shapeOf(bar)).toBe('own/1/both');
    if (resized === null) throw new Error('no resize listener');
    resized();
    expect(shapeOf(bar)).toBe('shared/2/none');
  });

  it('shows a lost RADAR at once', async () => {
    const { bar, ticker } = watch();
    expect(shapeOf(bar)).toBe('shared/2/none');
    measure = { ...ROOMY, lost: true, round: 0 };
    ticker.dataset.boardLost = 'true';
    await vi.waitFor(() => expect(shapeOf(bar)).toBe('own/1/radar'));
  });
});
