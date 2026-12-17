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
 * The bar's height never changes because a count changes (#714):
 *   - the fit counts every number at its reserved width (two digits), so
 *     9 and 10 decide the same;
 *   - once the bar has a shape it keeps it while the pill's content
 *     changes, as long as it still fits; when it no longer does, it grows
 *     at once, in lines first, so the pill's left edge stays where it is
 *     (RADAR and ROUND keep their place). It goes back to a smaller shape
 *     only on a resize, or once that shape has fitted with SHRINK_ROOM to
 *     spare for SHRINK_AFTER_MS and the pointer and the focus have left
 *     (never by itself under a resting pointer);
 *   - a board socket lost or back takes the best shape at once, so a lost
 *     RADAR shows at once.
 *
 * Every width read is the piece's own (none of them changes with the
 * answer), so writing the answer never changes the next reading: no loop.
 */

import { layoutBox, overlaps, type LayoutBox } from './steady-press.js';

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

/** The bar's shape: where the pill is, on how many lines, and what of
 * RADAR and ROUND shows. */
export interface HealthRowShape {
  readonly row: 'shared' | 'own';
  readonly lines: 1 | 2;
  readonly ticker: TickerShows;
}

export interface HealthRowPlace extends HealthRowShape {
  /** The pill's width on two lines as drawn: its longer line and its
   * chrome, rounded up, and a pixel spare so sub-pixel rounding never
   * wraps the longer line. */
  readonly twoLines: number;
}

/** What made the bar look again. A resize (the window, the bar's width,
 * the fonts) takes the best shape at once; a change to the pill keeps the
 * shape while it fits; `settle` is the shrink wait running out. */
export type PlaceCause = 'resize' | 'content' | 'settle';

export interface HealthRowChoice {
  readonly place: HealthRowPlace;
  /** A smaller shape that fits with SHRINK_ROOM to spare: the bar takes it
   * once that has held for SHRINK_AFTER_MS. Null when there is none. */
  readonly shrinkTo: HealthRowPlace | null;
}

/** A piece fits where a pixel is left over: the layout rounds sub-pixel
 * widths its own way. */
const SPARE = 1;

/** The room a smaller shape must leave before the bar goes back to it on
 * its own: a few digits more, so it is not undone at the next count. */
export const SHRINK_ROOM = 48;

/** How long a smaller shape must have fitted with SHRINK_ROOM to spare. */
export const SHRINK_AFTER_MS = 10_000;

const sum = (values: readonly number[]): number => values.reduce((total, value) => total + value, 0);

/** A number as the pill draws it in one reserved slot: digits, and a
 * decimal or clock part with them (12.3, 4:05). */
export const NUMBER_TOKEN = /\d+(?:[.,:]\d+)*/gu;

/** Every number at its reserved width: one digit counts as two (as the
 * pill's two-digit number slots reserve), every digit as a 0, so 9 and 10
 * measure the same; 100 grows, as it does on screen. */
export function reserveDigits(text: string): string {
  return text.replace(NUMBER_TOKEN, (token) => (token.length === 1 ? '00' : token.replace(/\d/gu, '0')));
}

/** Every shape in the order the bar prefers them, and whether one fits. */
function shapesFor(measure: HealthRowMeasure): {
  readonly order: readonly HealthRowShape[];
  readonly fits: (shape: HealthRowShape, spare: number) => boolean;
  readonly twoLines: number;
} {
  const line = sum(measure.line) + measure.pillGap * Math.max(0, measure.line.length - 1);
  const oneLine = measure.chrome + line + (measure.checks > 0 ? measure.pillGap + measure.checks : 0);
  const twoLines = Math.ceil(measure.chrome + Math.max(line, measure.checks)) + 1;
  // Widest first: ROUND steps aside first, then RADAR; a lost RADAR stays.
  const options: readonly TickerShows[] = measure.lost
    ? ['radar']
    : measure.radar > 0 && measure.round > 0 ? ['both', 'radar', 'none'] : measure.radar > 0 ? ['radar', 'none'] : ['none'];
  const last = options[options.length - 1];
  const tickerWidth = (shows: TickerShows): number =>
    shows === 'both' ? measure.radar + measure.tickerGap + measure.round : shows === 'radar' ? measure.radar : 0;
  // Row 1's room left over, with a gap between every two of its pieces.
  const room = (shows: TickerShows, pill: number | null): number => {
    const pieces = measure.fixed.length + (shows === 'none' ? 0 : 1) + (pill === null ? 0 : 1);
    return measure.inner - sum(measure.fixed) - tickerWidth(shows) - (pill ?? 0) - measure.gap * (pieces - 1);
  };
  const order: HealthRowShape[] = [];
  if (measure.pill && measure.tabsOnRowOne) {
    for (const ticker of options) order.push({ row: 'shared', lines: 1, ticker });
    if (measure.checks > 0) for (const ticker of options) order.push({ row: 'shared', lines: 2, ticker });
  }
  for (const lines of [1, 2] as const) for (const ticker of options) order.push({ row: 'own', lines, ticker });
  const fits = (shape: HealthRowShape, spare: number): boolean => {
    if (shape.row === 'shared') return room(shape.ticker, shape.lines === 1 ? oneLine : twoLines) >= spare;
    // On its own row the pill fits on two lines whatever its width (its
    // checks wrap), and the last of RADAR and ROUND's choices always fits.
    const tickerFits = shape.ticker === last || room(shape.ticker, null) >= spare;
    return tickerFits && (shape.lines === 2 || oneLine <= measure.inner - spare);
  };
  return { order, fits, twoLines };
}

const same = (a: HealthRowShape, b: HealthRowShape): boolean => a.row === b.row && a.lines === b.lines && a.ticker === b.ticker;

/** The best shape for the bar as measured, whatever it had before. */
export function placeHealth(measure: HealthRowMeasure): HealthRowPlace {
  return choosePlace(measure, null, 'resize').place;
}

/** The bar's next shape, from what it has now and what made it look. */
export function choosePlace(measure: HealthRowMeasure, previous: HealthRowShape | null, cause: PlaceCause): HealthRowChoice {
  const { order, fits, twoLines } = shapesFor(measure);
  const first = (spare: number, from = 0): number => {
    const index = order.findIndex((shape, at) => at >= from && fits(shape, spare));
    // The last shape (its own row, two lines, the last of RADAR and
    // ROUND's choices) always fits.
    return index < 0 ? order.length - 1 : index;
  };
  const at = (index: number): HealthRowPlace => {
    const shape = order[index];
    if (shape === undefined) throw new Error(`health row: no shape ${String(index)} of ${String(order.length)}`);
    return { ...shape, twoLines };
  };
  const now = previous === null ? -1 : order.findIndex((shape) => same(shape, previous));
  const current = order[now];
  // A resize, a first look, or a shape no longer among the choices (the
  // tabs took their own row): the best now.
  if (cause === 'resize' || current === undefined) return { place: at(first(SPARE)), shrinkTo: null };
  // It no longer fits: it grows at once. The pill grows in lines first,
  // beside the same RADAR and ROUND, so its left edge stays where it is
  // (opening "details" never slides the next control under the pointer);
  // where no more lines fit, by as little as it can.
  if (!fits(current, SPARE)) {
    const taller = order.findIndex(
      (shape) => shape.row === current.row && shape.ticker === current.ticker && shape.lines > current.lines && fits(shape, SPARE),
    );
    return { place: at(taller >= 0 ? taller : first(SPARE, now + 1)), shrinkTo: null };
  }
  const smaller = first(SHRINK_ROOM);
  if (smaller >= now) return { place: at(now), shrinkTo: null };
  if (cause === 'settle') return { place: at(smaller), shrinkTo: null };
  return { place: at(now), shrinkTo: at(smaller) };
}

/**
 * The shapes a press on "details" may leave the bar in, best first (#714):
 * the shape it has, while that still fits; then taller ones beside the
 * same RADAR and ROUND, so the pill's left edge stays where it is; else the
 * pill on a row of its own, which leaves row 1 where the press was. Never
 * RADAR or ROUND stepping aside: that slides the pill along under the
 * pointer. The last always fits.
 */
export function detailsChoices(measure: HealthRowMeasure, previous: HealthRowShape): readonly HealthRowPlace[] {
  const { order, fits, twoLines } = shapesFor(measure);
  const keeps = (shape: HealthRowShape): boolean =>
    shape.row === previous.row && shape.ticker === previous.ticker && shape.lines >= previous.lines;
  const shapes = [
    ...order.filter((shape) => keeps(shape) && fits(shape, SPARE)),
    ...order.filter((shape) => shape.row === 'own' && !keeps(shape) && fits(shape, SPARE)),
  ];
  return shapes.map((shape) => ({ ...shape, twoLines }));
}

/**
 * The pill as the fit reads it: its elements and their attributes, and its
 * text with every number at its reserved width. Titles and accessible
 * names, which say the same in words and take no room, are left out. Two
 * equal signatures fit the same, so a tick that changes only digits inside
 * their reserved slots (the wake age, every second) costs no fit.
 */
export function pillSignature(node: Node): string {
  if (node.nodeType === node.TEXT_NODE) return reserveDigits(node.nodeValue ?? '');
  if (!(node instanceof Element)) return '';
  const attributes = [...node.attributes]
    .filter((attribute) => attribute.name !== 'title' && !attribute.name.startsWith('aria-'))
    .map((attribute) => `${attribute.name}="${attribute.value}"`)
    .join(' ');
  return `<${node.tagName} ${attributes}>${[...node.childNodes].map(pillSignature).join('')}</>`;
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
function checksWidth(checks: Element): number {
  const shown = [...checks.children].filter(drawn).map((check) => check.getBoundingClientRect());
  if (shown.length === 0) return 0;
  return Math.max(...shown.map((box) => box.right)) - Math.min(...shown.map((box) => box.left));
}

/** A hidden copy of the pill beside it, every number at its reserved
 * width: it draws with the pill's own rules, and no one sees or hears it.
 * The caller removes it. */
function reservedCopy(pill: HTMLElement): HTMLElement {
  const copy = pill.cloneNode(true) as HTMLElement;
  for (const element of [copy, ...copy.querySelectorAll('[id]')]) element.removeAttribute('id');
  const walker = pill.ownerDocument.createTreeWalker(copy, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) node.nodeValue = reserveDigits(node.nodeValue ?? '');
  copy.setAttribute('aria-hidden', 'true');
  copy.inert = true;
  copy.style.cssText = 'position:absolute;left:0;top:0;width:max-content;visibility:hidden;pointer-events:none';
  pill.after(copy);
  return copy;
}

/** Reads the bar as drawn now, with RADAR and ROUND both let show and the
 * pill on one line, its numbers at their reserved widths. */
export function measureHealthRow(bar: HTMLElement, pill: HTMLElement): HealthRowMeasure {
  const barStyle = getComputedStyle(bar);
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
  const shown = !pill.hidden;
  let pillPart = { chrome: 0, pillGap: 0, line: [] as number[], checks: 0 };
  if (shown) {
    const copy = reservedCopy(pill);
    try {
      const copyStyle = getComputedStyle(copy);
      const checks = copy.querySelector('.command-health__parts');
      pillPart = {
        chrome: px(copyStyle.paddingLeft) + px(copyStyle.paddingRight) + px(copyStyle.borderLeftWidth) + px(copyStyle.borderRightWidth),
        pillGap: px(copyStyle.columnGap),
        line: [...copy.children].filter((child) => child !== checks && drawn(child)).map((child) => width(child)),
        checks: checks !== null && drawn(checks) ? checksWidth(checks) : 0,
      };
    } finally {
      copy.remove();
    }
  }
  return {
    inner: bar.clientWidth - px(barStyle.paddingLeft) - px(barStyle.paddingRight),
    gap: px(barStyle.columnGap),
    fixed: [width(brand), width(tabs), ...buttons],
    radar: width(ticker.querySelector('#command-radar')),
    round: width(ticker.querySelector('#command-round')),
    tickerGap: px(getComputedStyle(ticker).columnGap),
    lost: ticker.dataset.boardLost === 'true',
    pill: shown,
    ...pillPart,
    tabsOnRowOne: tabsBox.top < brandBox.bottom && tabsBox.bottom > brandBox.top,
  };
}

/** Keeps `data-health-row`, `data-health-lines` and `data-ticker` on the
 * bar current. `measure` is replaceable for tests; it reads the bar with
 * those three cleared. Returns a look again, as a resize would. */
export function watchHealthRow(
  bar: HTMLElement,
  pill: HTMLElement,
  win: Window & typeof globalThis,
  measure: (bar: HTMLElement, pill: HTMLElement) => HealthRowMeasure = measureHealthRow,
): () => void {
  const ticker = bar.querySelector(':scope > .command-bar__ticker');
  const updateNow = (): HTMLElement | null => pill.querySelector<HTMLElement>('.command-health__update');
  let shape: HealthRowShape | null = null;
  // The pill as last fitted, and where "details" was then: where a press on
  // it lands.
  let fitted: string | null = null;
  let detailsWas: LayoutBox | null = null;
  // The smaller shape the bar waits to take, and the wait. A different
  // smaller shape starts the wait again: it must have fitted throughout.
  let shrink: { readonly to: HealthRowShape; readonly stop: () => void } | null = null;
  const stopShrink = (): void => {
    shrink?.stop();
    shrink = null;
  };
  const apply = (where: HealthRowPlace): void => {
    bar.dataset.ticker = where.ticker;
    bar.dataset.healthRow = where.row;
    bar.dataset.healthLines = String(where.lines);
    bar.style.setProperty('--health-two-lines', `${String(where.twoLines)}px`);
  };
  /** A press on "details" never leaves Update Now where the press was: the
   * first of its choices in which Update Now covers no part of where
   * "details" was. */
  const afterDetails = (measured: HealthRowMeasure, held: HealthRowShape): HealthRowShape => {
    const choices = detailsChoices(measured, held);
    const last = choices[choices.length - 1];
    if (last === undefined) throw new Error('health row: no shape for the pill after "details"');
    const was = detailsWas;
    for (const choice of choices) {
      apply(choice);
      const update = layoutBox(updateNow(), bar);
      if (was === null || update === null || !overlaps(update, was)) return choice;
    }
    return last;
  };
  const place = (cause: PlaceCause | 'details'): void => {
    delete bar.dataset.healthLines;
    delete bar.dataset.ticker;
    const measured = measure(bar, pill);
    if (pill.hidden) {
      // Before the first snapshot: no shape to keep; the first snapshot
      // takes the best one.
      bar.dataset.ticker = placeHealth(measured).ticker;
      shape = null;
      fitted = null;
      detailsWas = null;
      stopShrink();
      delete bar.dataset.healthRow;
      return;
    }
    const held = cause === 'details' && shape !== null ? afterDetails(measured, shape) : shape;
    const choice = choosePlace(measured, held, cause === 'details' ? 'content' : cause);
    const where = choice.place;
    apply(where);
    shape = where;
    fitted = pillSignature(pill);
    detailsWas = layoutBox(pill.querySelector<HTMLElement>('.command-health__more'), bar);
    const to = choice.shrinkTo;
    if (to === null) stopShrink();
    else if (shrink === null || !same(shrink.to, to)) {
      stopShrink();
      shrink = { to, stop: waitToShrink() };
    }
  };
  /**
   * The wait for a smaller shape: SHRINK_AFTER_MS, and then for the pointer
   * to leave the bar and the focus the pill. The bar never goes back to a
   * smaller shape by itself under a resting pointer or a working keyboard:
   * that could bring Update Now under the pointer (#714). The fit is read
   * again when the wait ends. A touch can leave the hover stuck: that only
   * keeps the shape longer. Returns the stop.
   */
  const waitToShrink = (): (() => void) => {
    const focusIn = (next: EventTarget | null): boolean => next instanceof Node && pill.contains(next);
    const settle = (): void => {
      off();
      shrink = null;
      place('settle');
    };
    const left = (): void => {
      if (!focusIn(pill.ownerDocument.activeElement)) settle();
    };
    const focusLeft = (event: FocusEvent): void => {
      if (!bar.matches(':hover') && !focusIn(event.relatedTarget)) settle();
    };
    const off = (): void => {
      bar.removeEventListener('pointerleave', left);
      pill.removeEventListener('focusout', focusLeft);
    };
    const timer = win.setTimeout(() => {
      if (!bar.matches(':hover') && !focusIn(pill.ownerDocument.activeElement)) {
        settle();
        return;
      }
      bar.addEventListener('pointerleave', left);
      pill.addEventListener('focusout', focusLeft);
    }, SHRINK_AFTER_MS);
    return () => {
      win.clearTimeout(timer);
      off();
    };
  };
  const resize = (): void => place('resize');
  place('resize');
  win.addEventListener('resize', resize);
  // The bar's width alone: placing changes its height. The answer waits a
  // frame, since changing the bar inside its own resize callback is a
  // ResizeObserver loop.
  if (typeof win.ResizeObserver !== 'undefined') {
    let barWidth = bar.clientWidth;
    new win.ResizeObserver(() => {
      if (bar.clientWidth === barWidth) return;
      barWidth = bar.clientWidth;
      win.requestAnimationFrame(resize);
    }).observe(bar);
  }
  // The pill's content, and a button of row 1 shown or hidden: the shape
  // holds while it fits. A press on "details" has its own rule; a change of
  // digits inside their reserved slots alone needs no fit.
  const content = new win.MutationObserver((records) => {
    const details = records.some(
      (record) => record.target === pill && record.attributeName === 'data-details' && record.oldValue !== pill.getAttribute('data-details'),
    );
    if (details) {
      place('details');
      return;
    }
    if (fitted !== null && records.every((record) => pill.contains(record.target)) && pillSignature(pill) === fitted) return;
    place('content');
  });
  content.observe(pill, { subtree: true, childList: true, characterData: true, attributes: true, attributeOldValue: true });
  for (const button of bar.querySelectorAll(':scope > .pp-btn')) content.observe(button, { attributes: true, attributeFilter: ['hidden'] });
  // The board socket lost or back: the best shape at once, so a lost RADAR
  // shows at once.
  if (ticker !== null) new win.MutationObserver(resize).observe(ticker, { attributes: true, attributeFilter: ['data-board-lost'] });
  void win.document.fonts.ready.then(resize);
  return resize;
}
