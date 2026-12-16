/**
 * Where BUILD's health pill sits in the top bar, and which of RADAR and
 * ROUND show beside it, decided by fit (#693).
 *
 * Row 1 holds the brand, the PLAN and BUILD tabs, RADAR and ROUND, the
 * health pill and the buttons, in that order, the free room before the
 * buttons. The pill joins row 1 when it reads there in full: on one line
 * when that fits, else on two (the summary, its controls and the chips,
 * then the checks under them). RADAR and ROUND take what the pill leaves,
 * each only while it fits whole: ROUND steps aside first, then RADAR. Only
 * where even two lines would not fit does the pill take a row of its own;
 * RADAR and ROUND then share row 1 as far as it has room. A lost board
 * socket always shows RADAR (and never ROUND): the pill gives way to it.
 *
 * Every width read is the piece's own (none of them changes with what the
 * decision shows or where it puts the pill), so writing the answer never
 * changes the next reading: no loop. It is read again when the window
 * resizes (page zoom too), when the bar's width changes without one (a
 * scrollbar coming or going), when the pill's content or the board's state
 * changes, and once the fonts load.
 */

/** The widths that decide, in CSS px. */
export interface HealthRowMeasure {
  /** The bar's width inside its padding. */
  readonly inner: number;
  /** The bar's gap between pieces on a row. */
  readonly gap: number;
  /** Row 1's fixed pieces: the brand, the tabs and each button. */
  readonly fixed: readonly number[];
  /** RADAR's width, 0 where it cannot show at all. */
  readonly radar: number;
  /** ROUND's width, 0 where it cannot show at all (a lost board). */
  readonly round: number;
  /** The gap between RADAR and ROUND. */
  readonly tickerGap: number;
  /** The board socket is lost: RADAR always shows. */
  readonly lost: boolean;
  /** The pill is shown (it is hidden before the first snapshot). */
  readonly pill: boolean;
  /** The pill's padding and border, left and right. */
  readonly chrome: number;
  /** The gap between the pill's pieces on a line. */
  readonly pillGap: number;
  /** The pill's pieces on its first line: dot, summary, controls, chips. */
  readonly line: readonly number[];
  /** The checks' full width on one line, 0 when none show. */
  readonly checks: number;
  /** The tabs share the brand's row (they take their own below 720px). */
  readonly tabsOnRowOne: boolean;
}

/** Which of RADAR and ROUND show on row 1. */
export type TickerShows = 'both' | 'radar' | 'none';

export interface HealthRowPlace {
  readonly row: 'shared' | 'own';
  readonly lines: 1 | 2;
  readonly ticker: TickerShows;
  /** The pill's width on two lines as drawn: its longer line and its
   * chrome, rounded up, and a pixel spare so sub-pixel rounding never
   * wraps the longer line. */
  readonly twoLines: number;
}

const sum = (values: readonly number[]): number => values.reduce((total, value) => total + value, 0);

/** A piece fits where a pixel is left over: the layout rounds sub-pixel
 * widths its own way. */
const SPARE = 1;

/** Where the pill goes and what of RADAR and ROUND shows. */
export function placeHealth(measure: HealthRowMeasure): HealthRowPlace {
  const line = sum(measure.line) + measure.pillGap * Math.max(0, measure.line.length - 1);
  const oneLine = measure.chrome + line + (measure.checks > 0 ? measure.pillGap + measure.checks : 0);
  const twoLines = Math.ceil(measure.chrome + Math.max(line, measure.checks)) + 1;
  // Widest first: ROUND steps aside first, then RADAR; a lost RADAR stays.
  const options: readonly TickerShows[] = measure.lost
    ? ['radar']
    : measure.radar > 0 && measure.round > 0 ? ['both', 'radar', 'none'] : measure.radar > 0 ? ['radar', 'none'] : ['none'];
  const tickerWidth = (shows: TickerShows): number =>
    shows === 'both' ? measure.radar + measure.tickerGap + measure.round : shows === 'radar' ? measure.radar : 0;
  // Row 1's room left over, with a gap between every two of its pieces.
  const room = (shows: TickerShows, pill: number | null): number => {
    const pieces = measure.fixed.length + (shows === 'none' ? 0 : 1) + (pill === null ? 0 : 1);
    return measure.inner - sum(measure.fixed) - tickerWidth(shows) - (pill ?? 0) - measure.gap * (pieces - 1);
  };
  const widest = (pill: number | null): TickerShows | undefined => options.find((shows) => room(shows, pill) >= SPARE);
  const ownLines: 1 | 2 = oneLine <= measure.inner - SPARE ? 1 : 2;
  const own = (): HealthRowPlace => ({ row: 'own', lines: ownLines, ticker: widest(null) ?? options[options.length - 1] ?? 'none', twoLines });
  if (!measure.pill || !measure.tabsOnRowOne) return own();
  const besideOne = widest(oneLine);
  if (besideOne !== undefined) return { row: 'shared', lines: 1, ticker: besideOne, twoLines };
  const besideTwo = measure.checks > 0 ? widest(twoLines) : undefined;
  if (besideTwo !== undefined) return { row: 'shared', lines: 2, ticker: besideTwo, twoLines };
  return own();
}

function drawn(element: Element): boolean {
  return element.getBoundingClientRect().width > 0;
}

function width(element: Element | null): number {
  return element === null ? 0 : element.getBoundingClientRect().width;
}

/** The checks' whole line, however much of it shows: from the first
 * shown check's left edge to the last one's right (they never wrap on a
 * desktop), whatever the width of their box. */
function checksWidth(checks: HTMLElement): number {
  const shown = [...checks.children].filter(drawn).map((check) => check.getBoundingClientRect());
  if (shown.length === 0) return 0;
  return Math.max(...shown.map((box) => box.right)) - Math.min(...shown.map((box) => box.left));
}

/** Reads the bar as drawn now, with RADAR and ROUND both let show. */
export function measureHealthRow(bar: HTMLElement, pill: HTMLElement): HealthRowMeasure {
  const barStyle = getComputedStyle(bar);
  const pillStyle = getComputedStyle(pill);
  const px = (value: string): number => parseFloat(value) || 0;
  const brand = bar.querySelector(':scope > .command-bar__brand');
  const tabs = bar.querySelector(':scope > .room-tabs');
  const ticker = bar.querySelector<HTMLElement>(':scope > .command-bar__ticker');
  if (brand === null || tabs === null || ticker === null) {
    throw new Error('health row: the bar has no brand, tabs or ticker to measure');
  }
  const brandBox = brand.getBoundingClientRect();
  const tabsBox = tabs.getBoundingClientRect();
  const buttons = [...bar.querySelectorAll(':scope > .pp-btn')].filter(drawn).map((button) => width(button));
  const checks = pill.querySelector<HTMLElement>('.command-health__parts');
  const shown = !pill.hidden;
  const line = shown ? [...pill.children].filter((child) => child !== checks && drawn(child)).map((child) => width(child)) : [];
  return {
    inner: bar.clientWidth - px(barStyle.paddingLeft) - px(barStyle.paddingRight),
    gap: px(barStyle.columnGap),
    fixed: [width(brand), width(tabs), ...buttons],
    radar: width(ticker.querySelector('#command-radar')),
    round: width(ticker.querySelector('#command-round')),
    tickerGap: px(getComputedStyle(ticker).columnGap),
    lost: ticker.dataset.boardLost === 'true',
    pill: shown,
    chrome: px(pillStyle.paddingLeft) + px(pillStyle.paddingRight) + px(pillStyle.borderLeftWidth) + px(pillStyle.borderRightWidth),
    pillGap: px(pillStyle.columnGap),
    line,
    checks: shown && checks !== null && drawn(checks) ? checksWidth(checks) : 0,
    tabsOnRowOne: tabsBox.top < brandBox.bottom && tabsBox.bottom > brandBox.top,
  };
}

/** Keeps `data-health-row`, `data-health-lines` and `data-ticker` on the
 * bar current. */
export function watchHealthRow(bar: HTMLElement, pill: HTMLElement, win: Window & typeof globalThis): () => void {
  const ticker = bar.querySelector(':scope > .command-bar__ticker');
  const place = (): void => {
    // Measured with the pill on one line and RADAR and ROUND let show:
    // every piece keeps its own width whatever the answer.
    delete bar.dataset.healthLines;
    delete bar.dataset.ticker;
    const where = placeHealth(measureHealthRow(bar, pill));
    bar.dataset.ticker = where.ticker;
    if (pill.hidden) {
      delete bar.dataset.healthRow;
      return;
    }
    bar.dataset.healthRow = where.row;
    bar.dataset.healthLines = String(where.lines);
    bar.style.setProperty('--health-two-lines', `${where.twoLines}px`);
  };
  place();
  win.addEventListener('resize', place);
  // The bar's width alone: placing changes its height. The answer waits a
  // frame, since changing the bar inside its own resize callback is a
  // ResizeObserver loop.
  if (typeof win.ResizeObserver !== 'undefined') {
    let barWidth = bar.clientWidth;
    new win.ResizeObserver(() => {
      if (bar.clientWidth === barWidth) return;
      barWidth = bar.clientWidth;
      win.requestAnimationFrame(place);
    }).observe(bar);
  }
  const observer = new win.MutationObserver(place);
  observer.observe(pill, { subtree: true, childList: true, characterData: true, attributes: true });
  if (ticker !== null) observer.observe(ticker, { attributes: true, attributeFilter: ['data-board-lost'] });
  void win.document.fonts.ready.then(place);
  return place;
}
